// 全局错误边界 - 防止子组件报错导致白屏
import React from 'react';
import { Result, Button } from 'antd';

export class ErrorBoundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    console.error('[ErrorBoundary]', error, info.componentStack);
  }

  render() {
    if (this.state.error) {
      return (
        <Result
          status="error"
          title="页面出错了"
          subTitle={this.state.error.message}
          extra={[
            <Button type="primary" key="reload" onClick={() => window.location.reload()}>刷新页面</Button>,
            <Button key="home" onClick={() => { this.setState({ error: null }); window.location.hash = '#/dashboard'; }}>返回首页</Button>,
          ]}
        />
      );
    }
    return this.props.children;
  }
}
