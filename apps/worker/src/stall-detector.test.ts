import { expect, test } from 'vitest';
import { createStallDetector } from './stall-detector.js';

const clock = (): { now: () => number; advance: (ms: number) => void } => {
  let at = 0;
  return { now: () => at, advance: (ms: number) => (at += ms) };
};

test('stall detector never fails a long tool that keeps producing output', () => {
  const c = clock();
  const detector = createStallDetector({ idleMs: 60000, toolCapMs: 120000, now: c.now });
  detector.toolStarted();
  // 单个 write/bash 跑了 30 分钟，但每 30 秒都有流式输出：不该被判失败。
  for (let elapsed = 0; elapsed < 30 * 60000; elapsed += 30000) {
    c.advance(30000);
    detector.touch();
    expect(detector.check()).toBeNull();
  }
  detector.toolEnded();
  expect(detector.toolCount).toBe(0);
});

test('stall detector flags a tool with no output past the tool cap, and idle with no events', () => {
  const tool = clock();
  const toolDetector = createStallDetector({ idleMs: 60000, toolCapMs: 120000, now: tool.now });
  toolDetector.toolStarted();
  tool.advance(120001);
  expect(toolDetector.check()).toEqual({ reason: 'tool', value: 120000 });

  const idle = clock();
  const idleDetector = createStallDetector({ idleMs: 60000, toolCapMs: 120000, now: idle.now });
  idle.advance(59999);
  expect(idleDetector.check()).toBeNull();
  idle.advance(2);
  expect(idleDetector.check()).toEqual({ reason: 'idle', value: 60000 });

  // 一个短事件（哪怕只是 token 增量）就把静默计时清零。
  idleDetector.touch();
  expect(idleDetector.check()).toBeNull();
});

test('stall detector is off when both windows are 0 (pure Pi default: run until the model stops)', () => {
  const c = clock();
  const detector = createStallDetector({ idleMs: 0, toolCapMs: 0, now: c.now });
  c.advance(24 * 60 * 60000);
  expect(detector.check()).toBeNull();
  detector.toolStarted();
  c.advance(24 * 60 * 60000);
  expect(detector.check()).toBeNull();
});

test('tool end restarts the idle countdown so back-to-back tools do not look idle', () => {
  const c = clock();
  const detector = createStallDetector({ idleMs: 60000, toolCapMs: 300000, now: c.now });
  detector.toolStarted();
  c.advance(40000);
  detector.toolEnded();
  c.advance(59999);
  expect(detector.check()).toBeNull();
  c.advance(2);
  expect(detector.check()).toEqual({ reason: 'idle', value: 60000 });
});