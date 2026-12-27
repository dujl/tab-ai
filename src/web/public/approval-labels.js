// Pure ESM shared by the manager, adapters and browser.
export const presetLabels = {
  inherit: '使用 Agent 默认设置',
  ask: '每次申请都问我',
  risk: '常规操作自动批准',
  'native-auto': '交给 Agent 审查',
  quiet: '不再询问',
};
export const boundaryLabels = {
  inherit: '沿用默认范围',
  'read-only': '只读',
  workspace: '工作区内可写',
  sandbox: '启用终端沙箱',
  unrestricted: '不限边界（关闭沙箱）',
};
export const riskLabels = {
  high: '高风险',
  medium: '需要确认',
  unknown: '待确认',
  low: '常规操作',
};
