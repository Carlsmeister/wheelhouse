// Plain data, no JSX: test/loop-templates.test.mjs imports it to run every template through the server's validate.
export type Trigger = 'schedule' | 'idle' | 'output'

export type LoopTemplate = { name: string; about: string; instruction: string; trigger: Trigger; minutes?: number; pattern?: string }

export const TEMPLATES: LoopTemplate[] = [
  {
    name: 'Progress check',
    about: 'Every 15 min, each agent says what it got done, what comes next and what is in its way.',
    instruction: 'Give a short progress report: what you finished since the last check, what you are doing next, and anything blocking you.',
    trigger: 'schedule',
    minutes: 15,
  },
  {
    name: 'Keep them moving',
    about: 'When an agent goes idle, it picks up the next task, so the team never stalls.',
    instruction: 'If your current task is done, pick up the next open task and keep going. If nothing is left, say so in one line.',
    trigger: 'idle',
  },
  {
    name: 'Build rescue',
    about: 'As soon as a console prints FAILED, that agent stops and fixes the failure first.',
    instruction: 'The last command did not pass. Stop what you are doing, find the root cause of the failure and fix it before moving on.',
    trigger: 'output',
    pattern: 'FAILED',
  },
  {
    name: 'Test watchdog',
    about: 'Every 30 min the test suite runs, and anything failing gets fixed right there.',
    instruction:
      'Run the test suite. If anything fails, fix the root cause (not the test), run it again and commit the fix with a short message. If everything passes, reply only "ALL GREEN".',
    trigger: 'schedule',
    minutes: 30,
  },
  {
    name: 'Commit checkpoint',
    about: 'Every 20 min the work in progress is committed with a clear message, so nothing gets lost.',
    instruction: 'Commit your working changes now with a clear message that says what changed. Do not push.',
    trigger: 'schedule',
    minutes: 20,
  },
  {
    name: 'Review sweep',
    about: 'Every 30 min the latest changes are checked for bugs and dead code, and fixed.',
    instruction: 'Review the changes made since the last sweep for bugs, dead code and missed edge cases, and fix what you find.',
    trigger: 'schedule',
    minutes: 30,
  },
  {
    name: 'Hourly standup',
    about: 'Once an hour, every agent writes a three-line standup: done, doing, blocked.',
    instruction: 'Write a three-line standup: done, doing, blocked.',
    trigger: 'schedule',
    minutes: 60,
  },
]
