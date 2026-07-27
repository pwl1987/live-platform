import { useEffect, useState } from 'react';
import { Card, Form, Select, Button, Tag, Space, App, Divider, Input, Alert } from 'antd';
import { SaveOutlined, ReloadOutlined, SafetyOutlined } from '@ant-design/icons';
import api from '../api';

// 鉴权配置（异构对象，常用字段显式声明，其余走索引签名）
interface AuthConfig {
  publishAuthMode: string;
  publishIps?: string[];
  wangsuNodes?: string[];
  tokens?: string[];
  playAuthMode: string;
  playIps?: string[];
  [k: string]: unknown;
}

export default function Auth() {
  const { message } = App.useApp();
  const [cfg, setCfg] = useState<AuthConfig | null>(null);
  const [saving, setSaving] = useState(false);

  const load = async () => { try { setCfg((await api.auth.get()).data); } catch { /* 忽略加载失败 */ } };
  useEffect(() => { load(); }, []);

  const save = async () => {
    if (!cfg) return;
    setSaving(true);
    try { await api.auth.update(cfg); message.success('鉴权配置已保存，立即生效'); load(); }
    catch { message.error('保存失败'); }
    finally { setSaving(false); }
  };
  if (!cfg) return null;
  const set = (k: string, v: unknown) => setCfg({ ...cfg, [k]: v });

  return (
    <div style={{ maxWidth: 800, margin: '0 auto' }}>
      <Card className="lp-content-card" title={<><SafetyOutlined style={{ color: 'var(--lp-primary)' }} /> 推流鉴权</>}
        extra={<Space><Button icon={<ReloadOutlined />} onClick={load}>刷新</Button><Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={save}>保存</Button></Space>}>
        <Form layout="vertical">
          <Form.Item label="鉴权模式">
            <Select value={cfg.publishAuthMode} onChange={(v) => set('publishAuthMode', v)} size="large" options={[
              { value: 'off', label: '不鉴权（任何人可推流）' },
              { value: 'whitelist', label: 'IP 白名单（仅允许指定 IP）' },
              { value: 'token', label: 'Token 鉴权（推流地址需带 ?token=xxx）' },
            ]} />
          </Form.Item>
          {cfg.publishAuthMode !== 'off' && (
            <>
              <Form.Item label="允许推流的 IP / CIDR" tooltip="每行一个，支持 10.0.0.0/8 网段">
                <Input.TextArea value={(cfg.publishIps || []).join('\n')} onChange={(e) => set('publishIps', e.target.value.split('\n').filter(Boolean))}
                  rows={4} placeholder={'127.0.0.1&#10;10.0.0.0/8&#10;192.168.1.100'} style={{ fontFamily: 'monospace' }} />
              </Form.Item>
              <Form.Item label="网宿 CDN 节点 IP 段" tooltip="向网宿索取回源节点 IP，加入后 CDN 可正常回源">
                <Input.TextArea value={(cfg.wangsuNodes || []).join('\n')} onChange={(e) => set('wangsuNodes', e.target.value.split('\n').filter(Boolean))}
                  rows={3} placeholder={'向网宿索取节点 IP 段&#10;如 1.2.3.0/24'} style={{ fontFamily: 'monospace' }} />
              </Form.Item>
              {cfg.publishAuthMode === 'token' && (
                <Form.Item label="允许的 Token 列表" tooltip="推流地址 ?token=xxx 中的 xxx">
                  <Input.TextArea value={(cfg.tokens || []).join('\n')} onChange={(e) => set('tokens', e.target.value.split('\n').filter(Boolean))}
                    rows={3} placeholder={'token1&#10;token2'} style={{ fontFamily: 'monospace' }} />
                </Form.Item>
              )}
            </>
          )}
        </Form>
      </Card>

      <Card className="lp-content-card" title="拉流鉴权" style={{ marginTop: 16 }}
        extra={<Button type="primary" icon={<SaveOutlined />} loading={saving} onClick={save}>保存</Button>}>
        <Form layout="vertical">
          <Form.Item label="鉴权模式">
            <Select value={cfg.playAuthMode} onChange={(v) => set('playAuthMode', v)} size="large" options={[
              { value: 'off', label: '不鉴权（任何人可拉流）' },
              { value: 'whitelist', label: 'IP 白名单' },
              { value: 'token', label: 'Token 鉴权' },
            ]} />
          </Form.Item>
          {cfg.playAuthMode === 'whitelist' && (
            <Form.Item label="允许拉流的 IP / CIDR">
              <Input.TextArea value={(cfg.playIps || []).join('\n')} onChange={(e) => set('playIps', e.target.value.split('\n').filter(Boolean))} rows={3} style={{ fontFamily: 'monospace' }} />
            </Form.Item>
          )}
        </Form>
      </Card>

      <Card className="lp-content-card" title="说明" size="small" style={{ marginTop: 16 }}>
        <Divider style={{ margin: '8px 0' }} />
        <p><Tag color="blue">IP 白名单</Tag> 支持 CIDR 网段（如 <code>10.0.0.0/8</code>），仅列表内 IP 可推/拉流</p>
        <p><Tag color="green">Token</Tag> 推/拉流地址需带 <code>?token=xxx</code>，token 匹配才放行</p>
        <p><Tag color="orange">网宿 CDN</Tag> 把网宿回源节点 IP 加入白名单，CDN 即可正常回源拉流</p>
        <Alert type="info" message="鉴权通过 ZLM 的 on_publish / on_play hook 实现，保存后立即生效，无需重启。" style={{ marginTop: 8 }} />
      </Card>
    </div>
  );
}
