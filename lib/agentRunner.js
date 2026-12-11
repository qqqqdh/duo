const { readOnlyCodexArgs } = require('./readOnlyCodex');
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

function agyCommand(env = process.env) {
  if (env.AGY_BIN) return env.AGY_BIN;
  const name = process.platform === 'win32' ? 'agy.exe' : 'agy';
  for (const dir of (env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const bin = path.join(dir, name);
    if (fs.existsSync(bin)) return bin;
  }
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    const bin = path.join(env.LOCALAPPDATA, 'agy', 'bin', 'agy.exe');
    if (fs.existsSync(bin)) return bin;
  }
  return null;
}

function geminiCommand(env = process.env) {
  if (process.platform === 'win32') {
    // npm's Windows shim is a .cmd file; spawn cannot execute it with shell: false.
    for (const dir of (env.PATH || '').split(path.delimiter)) {
      if (!dir) continue;
      const script = path.join(dir, 'node_modules', '@google', 'gemini-cli', 'bundle', 'gemini.js');
      if (fs.existsSync(script)) return { bin: process.execPath, prefix: [script] };
    }
  }
  return { bin: 'gemini', prefix: [] };
}

function codexCommand(env = process.env) {
  if (env.CODEX_BIN) return { bin: env.CODEX_BIN, prefix: [] };
  if (process.platform === 'win32') {
    const dirs = (env.PATH || '').split(path.delimiter).filter(Boolean);
    for (const dir of dirs) {
      const bin = path.join(dir, 'codex.exe');
      if (fs.existsSync(bin)) return { bin, prefix: [] };
    }
    for (const dir of dirs) {
      const script = path.join(dir, 'node_modules', '@openai', 'codex', 'bin', 'codex.js');
      if (fs.existsSync(script)) return { bin: process.execPath, prefix: [script] };
    }
  }
  return { bin: 'codex', prefix: [] };
}

function isCodexUsageLimit(error) {
  return /(?:usage[\s_-]*limit|rate[\s_-]*limit|quota|\b429\b|credits? (?:exhausted|depleted)|out of credits)/i.test(error.message || '');
}

const AGENT_NAMES = { antigravity: 'Antigravity', codex: 'Codex' };

class AgentRunner {
  constructor() {
    this.agyBin = agyCommand();
    const codex = codexCommand();
    this.codexBin = codex.bin;
    this.codexPrefix = codex.prefix;
    this.timeoutMs = Number(process.env.AGENT_TIMEOUT_MS) || 15 * 60 * 1000;
    this.simDelayMs = 450;
  }

  /**
   * Run Antigravity CLI non-interactively
   */
  async runAntigravity({ prompt, projectDir, onLog, isSimulation = false, signal, simulatedOutput, access = 'read' }) {
    if (isSimulation) {
      return this._simulate('antigravity', simulatedOutput, onLog, signal);
    }

    const useAgy = Boolean(this.agyBin);
    const label = useAgy ? 'Antigravity' : 'Gemini';
    const command = useAgy ? { bin: this.agyBin, prefix: [] } : geminiCommand();
    onLog && onLog({ type: 'start', agent: 'antigravity', message: `${label} CLI 시작 중...` });

    const args = [...command.prefix, '-p', prompt];
    if (useAgy) {
      args.push('--output-format', 'json', '--sandbox', '--mode', access === 'edit' ? 'accept-edits' : 'plan', '--print-timeout', `${Math.ceil(this.timeoutMs / 1000)}s`);
      if (access !== 'edit') args.push('--settings', JSON.stringify({ permissions: { deny: ['write_file(*)', 'command(*)', 'mcp(*)'] } }));
    } else {
      args.push('--approval-mode', access === 'edit' ? 'auto_edit' : 'plan');
    }
    if (useAgy && projectDir) {
      args.push('--add-dir', projectDir);
    }

    const env = { ...process.env, PAGER: 'cat' };
    delete env.BAZE_API_KEY;
    const stdout = await this._spawn({
      agent: 'antigravity', label, bin: command.bin, args, env, projectDir, onLog, signal,
      notFound: useAgy ? 'AGY_BIN 실행 파일을 찾지 못했습니다. AGY_BIN 경로를 확인하세요.'
        : 'Gemini CLI를 찾지 못했습니다. npm install -g @google/gemini-cli 후 서버를 다시 시작하세요.'
    });
    let output = stdout.trim();
    if (useAgy) {
      const result = JSON.parse(output);
      if (result.status !== 'SUCCESS' || !result.response?.trim()) throw new Error('Antigravity: ' + (result.error || result.status || '응답 없음'));
      output = result.response.trim();
    }
    return { success: true, agent: 'antigravity', output, raw: stdout };
  }

  /**
   * Run Codex CLI non-interactively
   */
  async runCodex({ prompt, projectDir, onLog, isSimulation = false, signal, simulatedOutput, access = 'read', routing = {} }) {
    if (isSimulation) {
      return this._simulate('codex', simulatedOutput, onLog, signal);
    }

    const options = { prompt, projectDir, onLog, signal, access };
    if (!routing.primaryExhausted) {
      try {
        return await this._runCodexOnce(options);
      } catch (error) {
        if (signal?.aborted || !isCodexUsageLimit(error)) throw error;
        routing.primaryExhausted = true;
        if (!process.env.BAZE_API_KEY) {
          error.retryable = false;
          throw error;
        }
        onLog?.({ type: 'start', agent: 'codex', message: 'Codex 한도에 도달해 이 스프린트는 FactChat으로 이어갑니다.' });
      }
    }
    try {
      return await this._runCodexOnce({ ...options, factchat: true });
    } catch (error) {
      error.retryable = false;
      throw error;
    }
  }

  async _runCodexOnce({ prompt, projectDir, onLog, signal, access = 'read', factchat = false }) {
    onLog && onLog({ type: 'start', agent: 'codex', message: factchat ? 'FactChat의 ChatGPT 모델로 Codex CLI 시작 중...' : 'OpenAI Codex CLI 시작 중...' });

    const args = [
      ...this.codexPrefix,
      'exec',
      ...(access === 'read' ? await readOnlyCodexArgs(this.codexBin, this.codexPrefix, projectDir, signal) : []),
      ...(factchat ? [
        '-c', 'model_provider=factchat',
        '-c', 'model_providers.factchat.name=BAZE',
        '-c', 'model_providers.factchat.base_url="https://factchat.mindlogic-kr-api.com/v1/gateway"',
        '-c', 'model_providers.factchat.env_key=BAZE_API_KEY',
        '-c', 'model_providers.factchat.wire_api=responses',
        '-m', process.env.BAZE_MODEL || 'gpt-5.6-terra'
      ] : []),
      '--sandbox', access === 'edit' ? 'workspace-write' : 'read-only',
      '--skip-git-repo-check',
      '-C', projectDir || process.cwd(),
      '-'
    ];

    const env = { ...process.env, PAGER: 'cat' };
    if (!factchat) delete env.BAZE_API_KEY;
    const stdout = await this._spawn({
      agent: 'codex', label: 'Codex', bin: this.codexBin, args, env, projectDir, onLog, signal, input: prompt,
      notFound: 'Codex CLI를 찾지 못했습니다. CODEX_BIN 경로 또는 Codex 설치 상태를 확인하고 서버를 다시 시작하세요.'
    });
    // Codex CLI outputs preamble headers, user prompt, and response. Extract the response portion cleanly.
    return { success: true, agent: 'codex', output: this._cleanCodexOutput(stdout), raw: stdout };
  }

  _spawn({ agent, label, bin, args, env, projectDir, onLog, signal, input, notFound }) {
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

    return new Promise((resolve, reject) => {
      const startedAt = Date.now();
      const proc = spawn(bin, args, {
        cwd: projectDir || process.cwd(),
        env,
        signal: combined,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
      });

      if (input !== undefined) {
        proc.stdin.on('error', (err) => {
          if (err.code !== 'EPIPE') reject(err);
        });
        proc.stdin.end(input);
      }

      let stdout = '';
      let stderr = '';

      proc.stdout.on('data', (data) => {
        const str = data.toString();
        stdout += str;
        onLog && onLog({ type: 'stdout', agent, text: str });
      });

      proc.stderr.on('data', (data) => {
        const str = data.toString();
        stderr += str;
        onLog && onLog({ type: 'stderr', agent, text: str });
      });

      let abortError = null;
      proc.on('close', (code, exitSignal) => {
        if (abortError) {
          reject(abortError);
        } else if (code === 0) {
          resolve(stdout);
        } else {
          reject(new Error(`${label} ${exitSignal ? `terminated by ${exitSignal}` : `exited with code ${code}`} after ${Math.round((Date.now() - startedAt) / 1000)}s: ${(stderr || stdout).slice(-2000)}`));
        }
      });

      proc.on('error', (err) => {
        if (combined.aborted) {
          // Settle once the killed process has exited so a retry never overlaps it.
          abortError = timeoutSignal.aborted && !signal?.aborted
            ? new Error(`${label} 응답 시간 초과 (${Math.round(this.timeoutMs / 1000)}초)`)
            : err;
          if (proc.exitCode !== null || proc.signalCode !== null) reject(abortError);
        } else if (err.code === 'ENOENT') {
          reject(new Error(notFound));
        } else {
          reject(err);
        }
      });
    });
  }

  _cleanCodexOutput(raw) {
    if (!raw) return '';
    // Look for lines after "codex" marker in the CLI session dump
    const codexMarker = '\ncodex\n';
    const markerIndex = raw.lastIndexOf(codexMarker);
    if (markerIndex !== -1) {
      let content = raw.substring(markerIndex + codexMarker.length);
      // Remove trailing "tokens used ..."
      const tokenIndex = content.lastIndexOf('\ntokens used\n');
      if (tokenIndex !== -1) {
        content = content.substring(0, tokenIndex);
      }
      return content.trim();
    }
    return raw.trim();
  }

  // Fallback simulator for instant previews or testing
  async _simulate(agent, output, onLog, signal) {
    const streams = {
      antigravity: [
        '요청과 이전 단계 맥락을 분석하고 있습니다...',
        '작업 공간 구조를 확인하고 변경 사항을 준비 중입니다.',
        '결과를 정리하고 있습니다.'
      ],
      codex: [
        '전달받은 결과물을 교차 검증 중입니다...',
        '엣지 케이스, 오류 처리, 보안 문제를 점검 중입니다.',
        '검토 의견과 보완 사항을 정리하고 있습니다.'
      ]
    };
    for (const msg of streams[agent]) {
      if (signal?.aborted) throw signal.reason;
      onLog && onLog({ type: 'stdout', agent, text: msg + '\n' });
      await new Promise(r => setTimeout(r, this.simDelayMs));
    }
    if (signal?.aborted) throw signal.reason;
    return { success: true, agent, output: output || `[${AGENT_NAMES[agent]} 시뮬레이션 응답]` };
  }
}

module.exports = new AgentRunner();
module.exports.agyCommand = agyCommand;
module.exports.geminiCommand = geminiCommand;
module.exports.codexCommand = codexCommand;
module.exports.isCodexUsageLimit = isCodexUsageLimit;
