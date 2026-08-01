// 角标管理 - 全局角标库 + ffmpeg overlay/drawtext 滤镜生成
// 4 种角标：台标Logo(图片) / 滚动字幕(跑马灯) / 文字条(标题时间) / 提示标(LIVE/倒计时)
import { createCrudStore } from './store.js';
import { escapeFilterText } from './ffmpeg-safe.js';

// drawtext 颜色值白名单（防 : 破坏 filter 图）
function safeColor(c, fallback) {
  return (typeof c === 'string' && /^[#a-zA-Z0-9@.()% ]+$/.test(c)) ? c : fallback;
}

// 全局角标库
const store = createCrudStore('overlays.json', []);

export const overlays = {
  list: () => store.list(),
  get: (id) => store.get(id),
  // type: logo | ticker | textbar | badge
  // config 因类型而异：
  //   logo:   { file, position: 'top-left'|'top-right'|'bottom-left'|'bottom-right', scale: 0.15, opacity: 1 }
  //   ticker: { text, color, bgcolor, speed, position: 'bottom' }
  //   textbar:{ text, color, bgcolor, position: 'top'|'bottom' }
  //   badge:  { type: 'live'|'countdown', text, position, color, bgcolor }
  add: ({ name, type, config, remark = '' } = {}) => {
    if (!['logo', 'ticker', 'textbar', 'badge'].includes(type)) throw new Error(`无效角标类型: ${type}`);
    return store.add({ name: name || type, type, config, remark });
  },
  update: (id, patch) => store.update(id, patch),
  remove: (id) => store.remove(id),
};

// 位置 → ffmpeg overlay 坐标映射（输入输出都是 W×H 视频尺寸）
function positionToXY(position, _scaleW = 0) {
  // overlay 滤镜用 W(主视频宽) H(主视频高) w(角标宽) h(角标高)
  const margin = 20;
  switch (position) {
    case 'top-left': return `${margin}:${margin}`;
    case 'top-right': return `W-w-${margin}:${margin}`;
    case 'bottom-left': return `${margin}:H-h-${margin}`;
    case 'bottom-right': return `W-w-${margin}:H-h-${margin}`;
    case 'top': return `(W-w)/2:${margin}`;
    case 'bottom': return `(W-w)/2:H-h-${margin}`;
    default: return `${margin}:${margin}`;
  }
}

// 根据房间启用的角标列表，生成 ffmpeg filter_complex 片段
// 返回 { videoFilter: "[v0][l1]overlay=...[v1];...", needsInputs: ['/media/...'] }
// [AI修复] 角标 position 白名单校验：越界值静默走默认会生成非预期布局，
// 此处显式校验并抛出，使配置错误在组装期暴露而非静默降级。
const VALID_POSITIONS = new Set([
  'top-left', 'top-right', 'bottom-left', 'bottom-right', 'top', 'bottom',
]);

export function buildOverlayFilter(enabledOverlays, opts = {}) {
  if (!enabledOverlays || enabledOverlays.length === 0) return { videoFilter: null, extraInputs: [] };

  for (const ov of enabledOverlays) {
    const cfg = ov.config || {};
    if (cfg.position && !VALID_POSITIONS.has(cfg.position)) {
      throw new Error(`无效的角标 position: "${cfg.position}"，允许值: ${[...VALID_POSITIONS].join(', ')}`);
    }
  }

  const filters = [];
  const extraInputs = [];
  let inputIdx = 0; // 图片/角标素材从输入序号1开始（0是主视频）
  let prevLabel = '0:v'; // 初始是主视频流
  let step = 0;

  for (const ov of enabledOverlays) {
    const cfg = ov.config || {};
    const outLabel = `v${++step}`;
    const posXY = positionToXY(cfg.position);

    if (ov.type === 'logo') {
      // 图片 logo：作为额外输入，overlay 上去
      const idx = ++inputIdx;
      extraInputs.push({ type: 'image', file: cfg.file, scale: cfg.scale || 0.15, opacity: cfg.opacity || 1 });
      const scaleExpr = cfg.scale ? `[${idx}:v]scale=iw*${cfg.scale}:ih*${cfg.scale}[s${idx}];` : '';
      // [AI修复] 原拼接误用 "||" 生成非法 filter 图（[s${idx}||${idx}:v]），
      // 正确应为 overlay 输入标签 [${prevLabel}] 与缩放后的 logo 流 [s${idx}]。
      const logoInput = cfg.scale ? `[s${idx}]` : `[${idx}:v]`;
      filters.push(`${scaleExpr}[${prevLabel}]${logoInput}overlay=${posXY}[${outLabel}]`);
      prevLabel = outLabel;
    } else if (ov.type === 'ticker') {
      // 滚动字幕（跑马灯）：drawtext + x 随时间滚动
      const speed = cfg.speed || 100; // 像素/秒
      const text = escapeFilterText(cfg.text || '');
      filters.push(`[${prevLabel}]drawtext=text='${text}':fontsize=36:fontcolor=${safeColor(cfg.color, 'white')}:box=1:boxcolor=${safeColor(cfg.bgcolor, 'black@0.7')}:boxborderw=10:x='if(lt(t,((W+w)/${speed})+1),W-w-mod(t*${speed}\\,W+w),W-w)':y='H-h-30'[${outLabel}]`);
      prevLabel = outLabel;
    } else if (ov.type === 'textbar') {
      // 文字条：静态文字（支持 {time} 实时时间变量）
      let text = escapeFilterText(cfg.text || '');
      // ffmpeg drawtext 支持 localtime 做实时时钟
      text = text.replace('{time}', '%{localtime}');
      const yPos = cfg.position === 'top' ? '20' : 'H-h-20';
      filters.push(`[${prevLabel}]drawtext=text='${text}':fontsize=40:fontcolor=${safeColor(cfg.color, 'white')}:box=1:boxcolor=${safeColor(cfg.bgcolor, 'black@0.6')}:boxborderw=15:x=(W-w)/2:y=${yPos}[${outLabel}]`);
      prevLabel = outLabel;
    } else if (ov.type === 'badge') {
      // 提示标（LIVE 红点+文字 / 倒计时）
      if (cfg.type === 'live') {
        filters.push(`[${prevLabel}]drawtext=text='● LIVE':fontsize=36:fontcolor=red:box=1:boxcolor=black@0.6:boxborderw=8:x=W-w-20:y=20:fontcolor_expr='if(mod(t\\,1)\\,red\\,red@0.5)'[${outLabel}]`);
        prevLabel = outLabel;
      } else if (cfg.type === 'countdown') {
        filters.push(`[${prevLabel}]drawtext=text='%{eif\\:floor(3600-t)\\:d}:%{eif\\:floor(60-t)%60\\:d}':fontsize=48:fontcolor=yellow:box=1:boxcolor=black@0.7:boxborderw=10:x=20:y=20[${outLabel}]`);
        prevLabel = outLabel;
      }
    }
  }

  if (opts.format === 'vf') {
    // 仅文字类（ticker/textbar/badge）可直接追加到 -vf 链（无额外输入）；logo 需图片输入，vf 模式跳过（R4）
    const vfFilters = filters
      .filter((f) => !f.includes('overlay=') && !f.includes('[s'))
      .map((f) => {
        const m = f.match(/^\s*\[[^\]]+\](.*?)(\[[^\]]+\])?\s*$/);
        return m ? m[1] : f;
      });
    return { videoFilter: vfFilters.join(',') || null };
  }
  return {
    // 返回最后的输出标签（供 -map 使用）
    outputLabel: prevLabel === '0:v' ? null : prevLabel,
    filterChain: filters.join(';'),
    extraInputs,
  };
}
