import React from 'react';
import ReactDOM from 'react-dom/client';
import { HashRouter } from 'react-router-dom';
import { ConfigProvider, App as AntdApp } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import App from './App';
import { ErrorBoundary } from './components/ErrorBoundary';
import './index.css';

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ErrorBoundary>
    <ConfigProvider locale={zhCN} theme={{
      token: {
        colorPrimary: '#3b82f6',
        borderRadius: 8,
        fontSize: 13,
      },
      components: {
        Menu: { itemHeight: 40, iconSize: 15 },
        Card: { borderRadiusLG: 12 },
        Button: { borderRadius: 8, controlHeight: 34 },
      },
    }}>
      <AntdApp>
        <HashRouter>
          <App />
        </HashRouter>
      </AntdApp>
    </ConfigProvider>
    </ErrorBoundary>
  </React.StrictMode>
);
