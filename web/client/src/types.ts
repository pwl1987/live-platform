// 跨页面共享的基础类型（用于消除 any，保持 API 响应结构的最小契约）

// 直播间（来自 /api/rooms，异构对象，常用字段显式声明，其余走索引签名）
export interface Room {
  id: string;
  name: string;
  status: string;
  app?: string;
  stream?: string;
  [k: string]: unknown;
}

// 后端错误统一形态（axios 拦截器在 401 时跳转，业务错误多带 error 字段）
export interface ApiError {
  response?: { status?: number; data?: { error?: string } };
  message?: string;
}
