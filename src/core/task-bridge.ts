import { TASK_MCP_SERVER } from '../brand.js';
import { testSelection, type TestSelection } from './isolated-tests.js';
import { z } from 'zod';
import { childTaskSchema, taskResultSchema } from './task-model.js';
import type { TaskQuestions } from './task-questions.js';
import type { Tasks } from './tasks.js';
import { topicReportSchema } from './topic-control.js';
import { capabilityBridge } from './capability-bridge.js';
import { reportDraftSchema } from './report-model.js';
import { recoveryInputSchema } from './task-recovery.js';

// Manager installs the topic handler on every session bridge. Standalone
// callers may omit it, or opt into questions and isolated tests separately.
export const TASK_BRIDGE_REQUIRED_TOOLS = [
  'task_list',
  'task_create',
  'task_progress',
  'task_report',
  'task_review',
  'task_report_read',
  'task_experience',
  'task_cancel',
  'task_diagnose',
  'task_recover',
  'topic_report',
] as const;
export const TASK_BRIDGE_TOOL_NAMES = [
  ...TASK_BRIDGE_REQUIRED_TOOLS,
  'task_answer',
  'task_escalate',
  'task_test_isolated',
] as const;
const taskToolNames = new Set<string>(TASK_BRIDGE_TOOL_NAMES);

export function isTaskBridgeToolName(
  toolName: string,
  serverPrefix = `mcp__${TASK_MCP_SERVER}__`,
): boolean {
  return (
    toolName.startsWith(serverPrefix) && taskToolNames.has(toolName.slice(serverPrefix.length))
  );
}

export async function taskBridge(
  tasks: Tasks,
  sessionId: string,
  signal: AbortSignal,
  ensure?: () => void,
  topicReport?: (input: unknown) => unknown,
  authorize?: () => void,
  readReport?: (reportId: string) => unknown,
  test?: (input: TestSelection) => Promise<unknown>,
  questions?: TaskQuestions,
) {
  return capabilityBridge(
    'tab-ai-tasks',
    (mcp, invoke) => {
      const call = <T>(fn: () => T | Promise<T>) =>
        invoke(() => {
          authorize?.();
          return fn();
        });
      if (questions) {
        const decision = {
          requestId: z.string().uuid(),
          reason: z.string().trim().min(1).max(1000),
        };
        mcp.registerTool(
          'task_answer',
          {
            description:
              '仅代答分派给本轮的低风险子任务选择题。answers 以问题 ID 为键、原选项数组为值。reason 必须说明用户决定或项目依据。禁止代为授权或猜测。',
            inputSchema: {
              ...decision,
              answers: z.record(z.string(), z.array(z.string().max(8000))),
            },
          },
          (input) =>
            call(() => questions.answer(sessionId, input.requestId, input.answers, input.reason)),
        );
        mcp.registerTool(
          'task_escalate',
          {
            description:
              '将无法可靠决定的子任务问题逐级交给上级或用户，说明原因。涉及风险必须在原因中明确指出。',
            inputSchema: decision,
          },
          (input) => call(() => questions.escalate(sessionId, input.requestId, input.reason)),
        );
      }
      if (test)
        mcp.registerTool(
          'task_test_isolated',
          {
            description:
              '在禁网临时副本中运行本项目预配置的 Python 测试，无宿主目录挂载。target 只能选择清单内的相对文件路径。不要对失败请求自动改用宿主命令。',
            inputSchema: testSelection.shape,
          },
          (input) => call(() => test(input)),
        );
      if (topicReport)
        mcp.registerTool(
          'topic_report',
          {
            description:
              '保存原话题的阶段进度或最终报告；启用任务编排后改用 task_progress / task_report。',
            inputSchema: topicReportSchema.shape,
          },
          (input) => call(() => topicReport(input)),
        );
      mcp.registerTool(
        'task_report_read',
        {
          description: '读取本任务、下级或已声明依赖的版本化交付报告，包括规格、验证和经验。',
          inputSchema: { reportId: z.string().uuid() },
        },
        (input) =>
          call(() =>
            readReport ? readReport(input.reportId) : tasks.readReport(sessionId, input.reportId),
          ),
      );
      mcp.registerTool(
        'task_experience',
        {
          description: '查找同一授权聊天范围内的可复用经验，返回来源报告与适用边界。',
          inputSchema: { query: z.string().max(200) },
        },
        (input) => call(() => tasks.experiences(sessionId, input.query)),
      );
      mcp.registerTool(
        'task_progress',
        {
          description:
            '主动提交阶段总结及有依据的经验，父任务下一轮可见；不结项、不自动唤醒父任务。整个目标完成才使用 task_report。',
          inputSchema: {
            summary: z.string().min(1).max(12000),
            lessons: reportDraftSchema.shape.lessons.optional(),
          },
        },
        (input) =>
          call(() => {
            ensure?.();
            return tasks.progress(sessionId, input.summary, false, input.lessons);
          }),
      );
      mcp.registerTool(
        'task_list',
        {
          description:
            '查看自己的任务及直接子任务的状态、结果版本和验收条件。不要循环轮询；正式交付就绪后自动安排本会话验收，按指定版本独立核验。',
          inputSchema: {},
        },
        () =>
          call(() => {
            if (!tasks.forSession(sessionId)) ensure?.();
            const records = tasks.listForSession(sessionId);
            const pendingQuestions = questions?.list(sessionId);
            if (pendingQuestions?.length && records.length)
              Object.assign(records[0]!, { pendingQuestions });
            return records;
          }),
      );
      mcp.registerTool(
        'task_create',
        {
          description:
            '创建独立子任务、话题与原生 Agent session，后端自动调度。默认继承当前父任务工作目录与 Agent，也可通过 workspace / agent / instructions 显式指定新配置；只传必要资料，不复制对话历史。用稳定 key 避免重复创建。等待子任务时结束本轮，勿 sleep 或轮询。',
          inputSchema: childTaskSchema.shape,
        },
        (input) =>
          call(() => {
            ensure?.();
            return tasks.createChild(sessionId, input);
          }),
      );
      mcp.registerTool(
        'task_report',
        {
          description:
            '保存当前任务整体目标的结构化成果。追问后需核对遗留事项，整体完成时提交新版本。子任务成功结束本轮并生成报告后自动安排父任务验收。阶段总结用 task_progress。',
          inputSchema: taskResultSchema.shape,
        },
        (input) =>
          call(() => {
            ensure?.();
            return tasks.report(sessionId, input);
          }),
      );
      mcp.registerTool(
        'task_review',
        {
          description:
            '验收自己的直接子任务的指定版本。核验产物后 accept=true；需要返工时 accept=false 且提供具体 feedback。',
          inputSchema: {
            taskId: z.string().uuid(),
            revision: z.number().int().min(1),
            accept: z.boolean(),
            feedback: z.string().max(8000),
          },
        },
        (input) =>
          call(() => {
            ensure?.();
            return tasks.review(
              sessionId,
              input.taskId,
              input.revision,
              input.accept,
              input.feedback,
            );
          }),
      );
      mcp.registerTool(
        'task_diagnose',
        {
          description:
            '诊断自己的任务或直接子任务的失败原因、有效模型和恢复动作；失败诊断不是成果回传，不循环轮询。',
          inputSchema: { taskId: z.string().uuid() },
        },
        (input) => call(() => tasks.diagnose(sessionId, input.taskId)),
      );
      mcp.registerTool(
        'task_recover',
        {
          description:
            '按 task_diagnose 的 failureId、expectedStageId、expectedRevision 对自己的任务或直接子任务进行受限恢复。使用稳定 key；默认模型只用于未显式指定模型的故障，未知副作用必须先提供对账结果。请求登记不代表执行成功。',
          inputSchema: { taskId: z.string().uuid(), ...recoveryInputSchema.shape },
        },
        (input) =>
          call(() => {
            const { taskId, ...request } = input;
            return tasks.recover(sessionId, taskId, request, () => {
              signal.throwIfAborted();
              authorize?.();
            });
          }),
      );
      mcp.registerTool(
        'task_cancel',
        {
          description: '取消自己的一个直接子任务及其后代；只有不再需要此工作时使用。',
          inputSchema: { taskId: z.string().uuid() },
        },
        (input) =>
          call(() => {
            ensure?.();
            const list = tasks.listForSession(sessionId);
            if (!list.slice(1).some((t) => t.id === input.taskId))
              throw new Error('只能取消直接子任务');
            tasks.cancel(input.taskId);
            return { cancelled: true };
          }),
      );
    },
    signal,
  );
}
