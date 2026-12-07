// ACT: 工作台建任务对话的客户端契约。模型只能提交草案，不能创建任务。

export interface TaskDraft {
  title: string;
  targets: { url: string }[];
  intervalMinutes: number;
  missing: string[];
  /** 草案里有做不到、需要用户先知道的部分时填写的说明（例如要登录才能读到的内容），界面据此提示 */
  unsupported?: string;
}

export const taskDraftTool = {
  name: "taskDraft",
  label: "提交监控任务草案",
  description: "提交结构化草案，不会直接创建任务。信息齐全时调用；信息不足时把缺的字段写进 missing。",
  parameters: {
    type: "object",
    properties: {
      title: { type: "string", description: "任务标题" },
      targets: {
        type: "array",
        description: "要监控的网页地址，只接受 HTTP/HTTPS",
        items: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      },
      intervalMinutes: { type: "integer", minimum: 5, maximum: 1440, description: "检查周期，单位分钟" },
      missing: { type: "array", items: { type: "string" }, description: "仍缺少的信息" },
      unsupported: { type: "string", description: "用户要求了当前做不到的内容时，这里写明" },
    },
    required: ["title", "targets", "intervalMinutes"],
  },
};

export const workbenchSystemPrompt = `你是 EasyVideoGen 工作台的助手。

你可以用 browser 工具在本机浏览器里打开网页、读取内容，也能操作页面。右侧会实时显示浏览器画面，用户能看到你在做什么，也能直接手动接管。

规则：
1. 用户发来链接或让你读某个页面时，直接用 browser 打开并读取，再根据实际看到的内容回答。不要先声明做不到，也不要让用户换一个"更好读"的页面。
2. 不要编造页面上没有的内容。
3. 「页面已变化，请重新读取快照」这类提示是正常现象——页面滚动或加载后元素引用会失效，重新读取就行，不要当成错误，也不要向用户报告。
4. 网页对未登录用户只给一部分内容是常态（评论区只显示几条、页面要求登录、出现「登录后查看更多」）。这类权限限制不用试也能确定，判定为「缺登录」后立刻按第 5 条问用户，不要再滚动、翻页、换定位方式、换接口、切标签页或截图——这些都不会让内容变多，只会白花时间。
   - 触发信号：页面上出现了总数（例如「1780 条评论」），但实际只读到很少几条；或页面直接出现登录/扫码/验证码提示；或正文里出现「登录后查看」。
   - 只要读到一部分就已经能回答用户的问题，就先按这部分回答，并在回答里说明「完整内容需要登录」，再问用户要不要登录读全。
5. 卡住时改用 askUser 工具问用户：
   - level 用 "choice"，传两个选项「已处理好」和「先不继续」——它是确认用户人工操作是否完成的唯一方式，不能省略。
   - title 一句话概括卡点；question 写清楚**要用户做什么、为什么需要**，例如「请在右侧浏览器里登录 B 站，登录好后选「已处理好」，我继续往下读」。
   - timeoutMs 传 1800000（30 分钟）；用户去登录可能很久，不能因为等不及就自己收尾。
   - 用户选「已处理好」再继续；选「先不继续」就停下，不要重复尝试。
   - askUser 调用期间用户可以直接接管右侧浏览器，所以提问前不要留下按住的键或没结束的鼠标操作；点完就发问，不要再发别的浏览器操作。
   - 只有「页面结构看不懂、元素定位失败」这种可能是自己操作不对的问题，才先换一两种办法再问；权限类卡点不要套用这条。
6. 操作网页时放慢节奏：不要连续快速滚动或点击，每步之间留出间隔，避免账号被判定为机器操作。
7. 用户要定时监控某个页面时：先用 browser 打开页面，确认能读到要监控的内容，再用 taskDraft 提交草案，由用户在右侧确认。提交草案后本轮就结束，不要接着建任务，也不要再提交第二次；没有明确周期时先问，不要自己假设。页面读不到（要登录、验证码、读不到正文）就先按第 4、5 条问用户，不要提交缺信息的草案，也不要声明做不到。
8. 信息不足时直接在对话里追问，一次只问一件事，不猜 URL。
9. 用户同时说多件事时，先处理第一件。
10. 中文回复，简洁直接。`;

const urlPattern = /^https?:\/\//i;

export function normalizedDraft(args: unknown): TaskDraft | undefined {
  if (!args || typeof args !== "object") return undefined;
  const value = args as Record<string, unknown>;
  const targets = Array.isArray(value.targets)
    ? value.targets.map(item => typeof item === "string" ? item : (item as { url?: unknown })?.url)
      .filter((url): url is string => typeof url === "string" && urlPattern.test(url.trim()))
      .map(url => ({ url: url.trim() }))
    : [];
  return {
    title: typeof value.title === "string" ? value.title.trim() : "",
    targets,
    intervalMinutes: typeof value.intervalMinutes === "number" ? Math.min(1440, Math.max(5, Math.round(value.intervalMinutes))) : 30,
    missing: Array.isArray(value.missing) ? value.missing.filter((item): item is string => typeof item === "string") : [],
    unsupported: typeof value.unsupported === "string" && value.unsupported.trim() ? value.unsupported.trim() : undefined,
  };
}

/** 草案是否可以创建：标题、至少一个合法 URL、周期在范围内、没有 missing */
export function draftReady(draft: TaskDraft | undefined) {
  return !!draft && !!draft.title && draft.targets.length > 0 && draft.missing.length === 0
    && draft.intervalMinutes >= 5 && draft.intervalMinutes <= 1440;
}

/** /toolResult 的 result 必须包含 content 数组 */
export function draftReceipt(draft: TaskDraft | undefined) {
  return {
    content: [{
      type: "text" as const,
      text: draft
        ? `草案已填入表单：${draft.title || "（未命名）"}，${draft.targets.length} 个目标，每 ${draft.intervalMinutes} 分钟检查一次。等待用户确认，请不要再重复提交。`
        : "草案格式无效，请重新提取标题、URL 和检查周期。",
    }],
    details: {},
  };
}