/* eslint-disable react-refresh/only-export-components -- 本文件同时导出常量（RECORD_MODES/TRANSCODE_PRESETS）供多组件复用，非纯组件模块 */
// 通用可复用组件
import type { ReactNode } from 'react';
import { TimePicker, Select } from 'antd';
import { VideoCameraOutlined, FileImageOutlined } from '@ant-design/icons';
import dayjs, { Dayjs } from 'dayjs';

export interface MediaFile {
  path?: string;
  name: string;
  [k: string]: unknown;
}
export interface MediaPickerData {
  videos?: MediaFile[];
  images?: MediaFile[];
}
type MediaFilter = 'video' | 'image' | 'all';
type MediaOption = { value?: string; labelText: string; label: ReactNode; data: MediaFile };

// ============ 时间选择器（HH:MM:SS）============
// value 是 "HH:MM:SS" 字符串，内部转 dayjs 操作
export function TimePickerSS({ value, onChange }: { value?: string | null; onChange?: (v: string | null) => void }) {
  return (
    <TimePicker
      value={value ? dayjs(value, 'HH:mm:ss') : null}
      onChange={(t) => onChange?.(t ? t.format('HH:mm:ss') : null)}
      format="HH:mm:ss"
      allowClear
      style={{ width: '100%' }}
      placeholder="选择时间"
    />
  );
}

// ============ 媒体选择器（从素材库选文件）============
// mediaData: { videos: [], images: [] }
// filter: 'video' | 'image' | 'all'
export function MediaPicker({ value, onChange, mediaData, filter = 'all', placeholder = '选择素材' }: { value?: string; onChange?: (v: string | undefined) => void; mediaData?: MediaPickerData; filter?: MediaFilter; placeholder?: string }) {
  let options: MediaOption[] = [];
  if (filter === 'video' || filter === 'all') {
    options = [...options, ...(mediaData?.videos || []).map((f: MediaFile) => ({ value: f.path, labelText: f.name, label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><VideoCameraOutlined />{f.name}</span>, data: f }))];
  }
  if (filter === 'image' || filter === 'all') {
    options = [...options, ...(mediaData?.images || []).map((f: MediaFile) => ({ value: f.path, labelText: f.name, label: <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><FileImageOutlined />{f.name}</span>, data: f }))];
  }
  return (
    <Select
      value={value}
      onChange={(v) => onChange?.(v)}
      placeholder={placeholder}
      options={options}
      showSearch
      filterOption={(input, option) => (option?.labelText || '').toLowerCase().includes(input.toLowerCase())}
      notFoundContent="素材库为空，请先上传"
      allowClear
    />
  );
}

// ============ Cron 时间选择器（简化版，按天/周选时间）============
// 把 cron 的 "0 HH * * *" 转成可视化的 时间+周期 选择
export function CronTimePicker({ value, onChange }: { value?: string | null; onChange?: (v: string | null) => void }) {
  // 解析现有 cron 值
  let timeVal: Dayjs | null = null;
  let period = 'daily';
  if (value) {
    const parts = value.split(/\s+/);
    if (parts.length >= 5) {
      const min = parts[0], hour = parts[1], dow = parts[4];
      timeVal = dayjs().hour(parseInt(hour) || 0).minute(parseInt(min) || 0);
      if (dow !== '*') period = 'weekly';
    }
  }
  return (
    <div style={{ display: 'flex', gap: 8 }}>
      <TimePicker
        value={timeVal}
        onChange={(t) => {
          if (!t) return onChange?.(null);
          const cron = `${t.minute()} ${t.hour()} * * ${period === 'weekly' ? '1' : '*'}`;
          onChange?.(cron);
        }}
        format="HH:mm"
        placeholder="时间"
        style={{ width: 120 }}
      />
      <Select
        value={period}
        style={{ width: 100 }}
        onChange={(p) => {
          period = p;
          if (timeVal) {
            const cron = `${timeVal.minute()} ${timeVal.hour()} * * ${p === 'weekly' ? '1' : '*'}`;
            onChange?.(cron);
          }
        }}
        options={[{ value: 'daily', label: '每天' }, { value: 'weekly', label: '每周' }]}
      />
    </div>
  );
}

// ============ 可视化录制/定时模式选择 ============
export const RECORD_MODES = [
  { value: 'manual', label: '手动控制', desc: '通过开关手动开始/停止录制' },
  { value: 'live', label: '跟随直播', desc: '直播启动自动录，结束自动停' },
  { value: 'daily', label: '按天定时', desc: '每天指定时段自动录制' },
  { value: 'weekly', label: '按周定时', desc: '每周指定时段自动录制' },
  { value: 'single', label: '单次定时', desc: '一次性定时录制' },
];

// 转码预设快选
export const TRANSCODE_PRESETS = [
  { name: '流畅 360p', codec: 'libx264', resolution: '640x360', vbitrate: 400, fps: 25 },
  { name: '标清 480p', codec: 'libx264', resolution: '854x480', vbitrate: 800, fps: 25 },
  { name: '高清 720p', codec: 'libx264', resolution: '1280x720', vbitrate: 1500, fps: 25 },
  { name: '超清 1080p', codec: 'libx264', resolution: '1920x1080', vbitrate: 3000, fps: 30 },
];
