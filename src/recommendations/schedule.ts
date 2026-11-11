import { z } from 'zod';

const clock = /^(?:[01]\d|2[0-3]):[0-5]\d$/;
const dayMs = 86_400_000;
const offsetMs = 8 * 60 * 60 * 1000;
export const readingScheduleSchema = z.object({
  userId: z.number().int().positive().safe(),
  times: z.array(z.string().regex(clock)).min(1).max(20),
  everyDays: z.number().int().min(1).max(365),
  nextAt: z.number().int().nonnegative(),
  enabled: z.boolean(),
});
export type ReadingSchedule = z.infer<typeof readingScheduleSchema>;
type Frequency = Pick<ReadingSchedule, 'times' | 'everyDays'>;

export const scheduleHelp =
  '发送 /schedule on 开启默认推送（每天 09:00）。\n/schedule 每天3次：每天 3 次，均匀安排在 09:00 至 21:00。\n/schedule 每3天：每 3 天 09:00 一次。\n/schedule 09:00,18:00：指定每天的时刻。\n/schedule 每3天 10:00：指定间隔与时刻。\n/schedule 查看，/schedule off 关闭。\n均为北京时间（UTC+8），每天最多 20 次，间隔 1 至 365 天。';

export function parseFrequency(argument: string): Frequency | null {
  if (argument === 'on') return { times: ['09:00'], everyDays: 1 };
  const countMatch = argument.match(/^(?:每天)?(\d{1,2})次$/);
  if (countMatch) {
    const count = Number(countMatch[1]);
    if (count < 1 || count > 20) return null;
    return {
      everyDays: 1,
      times: Array.from({ length: count }, (_, index) => {
        const minute = 9 * 60 + (count === 1 ? 0 : Math.round((index * 12 * 60) / (count - 1)));
        return `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
      }),
    };
  }
  const interval = argument.match(/^每(\d{1,3})天(?:\s+(.+))?$/);
  const everyDays = interval ? Number(interval[1]) : 1;
  const times = [
    ...new Set((interval ? (interval[2] ?? '09:00') : argument).split(/[,，、\s]+/)),
  ].sort();
  const parsed = readingScheduleSchema
    .pick({ times: true, everyDays: true })
    .safeParse({ times, everyDays });
  return parsed.success ? parsed.data : null;
}

export function nextReadingPush(frequency: Frequency, anchor: number, now: number): number {
  const anchorDay = Math.floor((anchor + offsetMs) / dayMs);
  const today = Math.floor((now + offsetMs) / dayMs);
  const cycleDay =
    anchorDay + Math.floor((today - anchorDay) / frequency.everyDays) * frequency.everyDays;
  for (const time of frequency.times) {
    const minute = Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
    const target = cycleDay * dayMs - offsetMs + minute * 60_000;
    if (target > now) return target;
  }
  const first = frequency.times[0];
  if (!first) throw new Error('A reading schedule requires at least one delivery time');
  return (
    (cycleDay + frequency.everyDays) * dayMs -
    offsetMs +
    (Number(first.slice(0, 2)) * 60 + Number(first.slice(3))) * 60_000
  );
}
