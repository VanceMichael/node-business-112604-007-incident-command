import { createReadStream, mkdirSync, openSync, appendFileSync, closeSync, existsSync, fsyncSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

// 只追加事件日志（JSON Lines）。
// 写入：append 后 fsync；进程内所有命令经同一队列串行化，日志顺序即事实顺序。
// 重启：完整回放重建状态，不依赖任何快照，保证“重启后仍能接续”。
export class EventStore {
  constructor(dir) {
    this.dir = dir;
    this.file = path.join(dir, 'events.log');
    this._appendQueue = Promise.resolve();
  }

  ensure() {
    mkdirSync(this.dir, { recursive: true });
  }

  async append(envelope) {
    const line = JSON.stringify(envelope) + '\n';
    // 串行化磁盘写入，避免两条事件交错。
    this._appendQueue = this._appendQueue.then(() => this._fsyncWrite(line));
    return this._appendQueue;
  }

  _fsyncWrite(line) {
    return new Promise((resolve, reject) => {
      let fd;
      try {
        fd = openSync(this.file, 'a');
        appendFileSync(fd, line);
        try { fsyncSync(fd); } catch { /* 部分文件系统不支持，演练环境忽略 */ }
        closeSync(fd);
        resolve();
      } catch (error) {
        try { if (fd !== undefined) closeSync(fd); } catch { /* ignore */ }
        reject(error);
      }
    });
  }

  async *readAll() {
    if (!existsSync(this.file)) return;
    const rl = readline.createInterface({
      input: createReadStream(this.file, { encoding: 'utf8' }),
      crlfDelay: Infinity,
    });
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      yield JSON.parse(trimmed);
    }
  }
}
