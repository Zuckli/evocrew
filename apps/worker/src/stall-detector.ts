/**
 * 单次 attempt 的存活判据。
 *
 * Pi 自己的 loop 没有墙钟限制：抓一页 400KB 财报、写一份大报告、跑一条 30 分钟的
 * bash，都是正常作业，不是故障。宿主该抓的是「静默」：
 *
 * - `idleMs`：完全没有任何引擎事件（turn_start / token 增量 / 工具进展）；
 * - `toolCapMs`：单个工具调用长时间没有任何输出（工具流式输出会刷新计时）。
 *
 * 两者都 <= 0 表示关闭对应判据（Pi 默认 = 跑到模型自己结束）。
 * 判据只看「有没有动静」，不看「已经跑了多久」——总时长本身永远不是失败理由。
 */
export type StallReason = 'idle' | 'tool';

export interface StallSignal {
  reason: StallReason;
  /** 触发判据的阈值（毫秒），用于遥测。 */
  value: number;
}

export interface StallDetectorOptions {
  idleMs: number;
  toolCapMs: number;
  now?: () => number;
}

export interface StallDetector {
  /** 任何引擎事件（轮次开始、token 增量、工具进展）都算活着。 */
  touch(): void;
  toolStarted(): void;
  toolEnded(): void;
  readonly toolCount: number;
  lastActivityAt(): number;
  check(): StallSignal | null;
}

export function createStallDetector(options: StallDetectorOptions): StallDetector {
  const now = options.now ?? (() => Date.now());
  let lastActivity = now();
  let activeTools = 0;

  return {
    touch() {
      lastActivity = now();
    },
    toolStarted() {
      activeTools += 1;
      lastActivity = now();
    },
    toolEnded() {
      activeTools = Math.max(0, activeTools - 1);
      lastActivity = now();
    },
    get toolCount() {
      return activeTools;
    },
    lastActivityAt() {
      return lastActivity;
    },
    check() {
      const at = now();
      const limit = activeTools > 0 ? options.toolCapMs : options.idleMs;
      if (limit <= 0) return null;
      if (at - lastActivity <= limit) return null;
      return { reason: activeTools > 0 ? 'tool' : 'idle', value: limit };
    },
  };
}