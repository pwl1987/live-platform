// 复制文本：优先 navigator.clipboard（仅 https / localhost 可用），
// HTTP 环境下 navigator.clipboard 为 undefined，回退到 textarea + execCommand。
// 返回是否复制成功；反馈（message）由各调用方处理，以便使用各自 App context 的 message。
export function copyText(text: string): boolean {
  try {
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text);
      return true;
    }
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.top = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}
