import { randomUUID } from 'node:crypto';

// 全系统统一时间口径：合成演练里也使用真实墙上时钟，事件发生时间由服务端落账。
export const nowIso = () => new Date().toISOString();

let sequence = 0;
export const newId = prefix => `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}${(sequence++).toString(36)}`;
