// ESLint flat config（A1: CI 门禁）
// 目标：作为合并门禁，拦截真实 bug（未定义变量、重复 key、不可达代码等），
// 不对样式做强制（pre-existing 代码债以 warning 暴露，不阻断 CI）。
import js from '@eslint/js';
import globals from 'globals';

export default [
  {
    ignores: ['node_modules/**', 'dist/**', 'config/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: {
        ...globals.node,
      },
    },
    rules: {
      // 有意的空 catch（如连接已关闭、忽略特定异常）在代码库中存在且安全
      'no-empty': 'off',
      // 未使用变量/参数：作为 warning 暴露技术债，不阻断首次门禁；新代码应保持整洁
      'no-unused-vars': ['warn', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // \x1f 等控制字符在此代码库中用作字段分隔符（如 upload-validation 的解析），属有意使用
      'no-control-regex': 'off',
    },
  },
];
