/**
 * 内部 AI 配置文件（重构版）
 *
 * 安全原则（P0 收口）：
 * - 端侧不再持有任何明文 API Key / PAT / Secret，全部托管于
 *   云函数 aiGateway 的环境变量（详见 cloudfunctions/aiGateway/README.md）。
 * - 本文件仅保留模型通道的路由声明与端侧运行时选项（如 UI 覆写）。
 * - provider 字段保留为 'gateway'，所有 AI 调用经由 services/gatewayClient.js
 *   转发至云端 aiGateway，实现密钥隔离、快慢分流与主备容灾。
 */

const developConfig = {
  provider: 'gateway',
  gateway: {
    // 端侧唯一出口：统一走云函数 aiGateway
    functionName: 'aiGateway'
  },
  providers: {
    // 密钥已移除：仅保留通道元数据，便于配置页展示通道状态
    xiaomi: { role: 'primary', channels: ['fast', 'slow', 'vision'] },
    coze: { role: 'agent', bots: {} },
    xfyun: { role: 'asr' },
    bai: { role: 'primary' },
    hunyuan: { role: 'fallback', model: 'hunyuan-turbos-latest' }
  }
};

const releaseConfig = JSON.parse(JSON.stringify(developConfig));

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

function getAIConfigByEnv(envVersion) {
  if (envVersion === 'release') return deepClone(releaseConfig);
  return deepClone(developConfig);
}

module.exports = {
  getAIConfigByEnv
};
