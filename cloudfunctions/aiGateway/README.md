/**
 * README: aiGateway 云函数部署与环境变量说明
 *
 * 部署：在微信开发者工具中右键 cloudfunctions/aiGateway → 上传并部署（云端安装依赖）。
 *
 * ============================================================
 * 当前模型接入方案（2026-12，对话/推理走 OpenAI 兼容中转站）
 * ============================================================
 * 中转站地址：https://wb.suyuhao.top/v1（glm-5.3-flash / kimi-k3.1-pro / deepseek-v4.1-flash）
 * 快慢分流原则：
 *   - 快通道 → glm-5.3-flash：意图路由、笔记摘要、记忆提炼（低延迟优先）
 *   - 慢通道 → kimi-k3.1-pro：DeepSolve 复杂推导、智能组卷、错题归因（强推理优先）
 *   - deepseek-v4.1-flash：同一中转站，可替换任一通道的 MODEL_NAME
 *
 * ⚠️ BASE_URL 只填到 /v1 为止，不要带 /chat/completions（网关代码会自动拼接，
 *    填全路径会变成 .../chat/completions/chat/completions 导致 404）。
 * ⚠️ 模型名必须与中转站 /v1/models 列表中的名称一字不差。
 *
 * 必须配置的环境变量（云开发控制台 → 云函数 → aiGateway → 配置）：
 *
 * 【快模型通道】glm-5.3-flash（意图路由/摘要/记忆提炼，低延迟）
 *   FAST_MODEL_BASE_URL   https://wb.suyuhao.top/v1
 *   FAST_MODEL_API_KEY    <中转站 API Key>
 *   FAST_MODEL_NAME       glm-5.3-flash
 *
 * 【慢模型通道】kimi-k3.1-pro（DeepSolve 推导/组卷/错题归因，强推理）
 *   SLOW_MODEL_BASE_URL   https://wb.suyuhao.top/v1
 *   SLOW_MODEL_API_KEY    <中转站 API Key（与快通道同一个中转则填同一个 Key）>
 *   SLOW_MODEL_NAME       kimi-k3.1-pro
 *
 * 【备用模型】deepseek-v4.1-flash（同一中转站）
 *   想切换通道时只需改对应通道的 MODEL_NAME，BASE_URL/KEY 不变。
 *
 * 视觉 OCR（板书/公式识别）：
 *   glm-5.3-flash 为多模态模型，可直接识图。默认未配置 VISION_* 时自动复用快模型通道
 *   （即用 glm-5.3-flash 识图），无需额外配置。
 *   如想用其他模型识图，可单独指定：
 *   VISION_MODEL_BASE_URL / VISION_MODEL_API_KEY / VISION_MODEL_NAME
 *   （例如填 deepseek-v4.1-flash 或 kimi-k3.1-pro，注意 BASE_URL 与 Key 配套）
 *
 * 向量 Embedding（SiliconFlow，中文优化 1024 维）：
 *   EMBEDDING_BASE_URL    https://api.siliconflow.cn/v1
 *   EMBEDDING_API_KEY     <SiliconFlow API Key（sk- 开头，cloud.siliconflow.cn → API 密钥）>
 *   EMBEDDING_MODEL       BAAI/bge-large-zh-v1.5
 *   未配置时网关自动降级为本地 256 维哈希向量（关键词式匹配，检索可用但语义泛化差）。
 *   ⚠️ 首次配置真实向量后必须重建知识库：重跑 kbSeeder + 重新保存个人笔记——
 *      向量维度从 256 变为 1024，新旧维度混存会导致余弦相似度静默失效。
 *
 * 讯飞星火「语音分析 API」voice-insight（WebApi，异步任务式，2026-12-04 接入）：
 *   接口域名（官方 demo 实际使用，注意是 http 非 https）：
 *     http://spark-openapi.cn-huawei-1.xf-yun.com
 *   鉴权：Spark HTTP URL 鉴权（HMAC-SHA256 + 双重 base64，值用双引号包裹，参数走 URL query）
 *   流程：create(音频外链) → 轮询 tasks/{taskId} → 转写文本在 data.content
 *   环境变量：
 *     XFYUN_APP_ID      <讯飞 APP_ID>
 *     XFYUN_API_KEY     <讯飞 API_KEY>
 *     XFYUN_API_SECRET  <讯飞 API_SECRET>
 *     （密钥只配在云函数环境变量，代码与文档不再留存明文，勿写回小程序代码）
 *     XFYUN_BASE_URL    可选，默认 http://spark-openapi.cn-huawei-1.xf-yun.com
 *     XFYUN_ASR_MODEL   可选，默认 xdeepseekv31（官方 demo 验证可用）
 *   注意：① 密钥只配在云函数环境变量，勿写回小程序代码；
 *         ② 音频必须给 URL（小程序端先传云存储换 fileID）；
 *         ③ 本机校园网 DNS 可能解析不了讯飞 API 域名，属正常——云函数机房可解析。
 *   部署后验证方法：在云开发控制台"云函数→aiGateway→测试"里执行：
 *     { "action": "asrProbe" }
 *   若返回 HTTP 200 + 业务 code（非 401/403/网络错误），说明 DNS 与鉴权均通。
 *
 * Coze 智能体（可选，不填则 RAG 答疑直接走快/慢通道）：
 *   COZE_PAT
 *   COZE_BOT_NOTE_SUMMARY / COZE_BOT_QA / COZE_BOT_EXAM / COZE_BOT_FLASHCARD / COZE_BOT_OCR
 *
 * ============================================================
 * 容灾机制
 * ============================================================
 * 任一通道主路超时（快路 8s / 慢路 30s）或返回 429/5xx 时，
 * 自动降级到微信云开发内置混元模型（hunyuan-turbos-latest），保证演示零中断。
 * 若未安装云开发 AI+ 扩展，需在云开发控制台开通，否则备路不可用。
 *
 * ============================================================
 * 云开发内置大模型（AI+ 扩展，已开通，零外部 Key）——备路容灾 + 扩展能力
 * ============================================================
 * 控制台 AI 页签已开通：hy4-flash、hy4、deepseek-v4.1-flash（生文）、
 * hunyuan-turbos-vision-video（视频理解）、hy-mt2-lite/plus/pro（翻译）。
 *
 * 用途一 · 主备容灾：外部模型通道（FAST/SLOW）超时或 429/5xx 时，
 *   自动降级到内置模型（零 Key，不依赖外部服务商可用性）：
 *   CLOUD_FALLBACK_FAST_MODEL   默认 hy4-flash
 *   CLOUD_FALLBACK_SLOW_MODEL   默认 hy4
 *
 * 用途二 · 新增扩展 action（网关直接支持，无需额外配置）：
 *   action=video     视频理解：录课视频 → 结构化学习笔记
 *                    payload: { fileID(云存储) 或 videoURL, prompt? }
 *                    可选 VIDEO_MODEL_NAME，默认 hunyuan-turbos-vision-video
 *   action=translate 翻译：教育场景中英互译（术语保留、公式原样）
 *                    payload: { text, targetLang: 'zh'|'en' }
 *                    可选 TRANSLATE_MODEL_NAME，默认 hy-mt2-lite
 *
 * 容灾链路总览：
 *   外部主路（glm/kimi/deepseek）→ 超时或 429/5xx → 内置备路（hy4 系列，零 Key）
 *   两层全挂才会报错，且 gateway_logs 会记录每次降级，答辩可展示真实容灾日志。
 *
 * 依赖的云数据库集合：gateway_logs（审计日志，自动写入）。
 */
