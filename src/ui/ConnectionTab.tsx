import { useEffect, useState } from 'preact/hooks';
import { MIN_POLL_INTERVAL_MINUTES } from '../config/local-config';
import type { TokenTestResult } from '../runtime/controller';

export interface ConnectionTabProps {
  readonly graphKey: string | null;
  readonly token: string;
  readonly pollIntervalMinutes: number;
  readonly disabled?: boolean;
  readonly onTokenChange: (next: string) => void;
  readonly onPollIntervalChange: (next: number) => void;
  readonly onTestToken: (token: string) => Promise<TokenTestResult>;
}

export function ConnectionTab(props: ConnectionTabProps) {
  const {
    graphKey,
    token,
    pollIntervalMinutes,
    disabled = false,
    onTokenChange,
    onPollIntervalChange,
    onTestToken,
  } = props;

  const [showToken, setShowToken] = useState(false);
  const [tokenTest, setTokenTest] = useState<
    | { readonly status: 'idle' }
    | { readonly status: 'testing' }
    | { readonly status: 'ok' }
    | { readonly status: 'error'; readonly message: string }
  >({ status: 'idle' });

  useEffect(() => {
    setTokenTest({ status: 'idle' });
  }, [token, graphKey]);

  const handleTestClick = async () => {
    setTokenTest({ status: 'testing' });
    const result = await onTestToken(token);
    if (result.ok) {
      setTokenTest({ status: 'ok' });
    } else {
      setTokenTest({ status: 'error', message: result.message });
    }
  };

  return (
    <>
      <div class="folio-row folio-row--stack">
        <div class="folio-row-text">
          <label class="folio-row-title" for="folio-readwise-token">
            Readwise Access Token
          </label>
          <div class="folio-row-desc">
            仅保存在本机，按图谱独立，绝不写入图谱页面或日志。
          </div>
        </div>
        <div class="folio-input-row">
          <input
            id="folio-readwise-token"
            type={showToken ? 'text' : 'password'}
            class="folio-input"
            placeholder="粘贴 Readwise Access Token"
            autocomplete="off"
            disabled={disabled}
            value={token}
            onInput={(e) => onTokenChange((e.target as HTMLInputElement).value)}
          />
          <button
            type="button"
            class="folio-btn"
            disabled={disabled}
            onClick={() => setShowToken((prev) => !prev)}
          >
            {showToken ? '隐藏' : '显示'}
          </button>
          <button
            type="button"
            class="folio-btn"
            disabled={disabled || tokenTest.status === 'testing'}
            onClick={() => void handleTestClick()}
          >
            {tokenTest.status === 'testing' ? '测试中...' : '测试连接'}
          </button>
        </div>

        {tokenTest.status === 'ok' && (
          <div class="folio-notice folio-notice--ok">连接验证通过（Readwise Token 有效）</div>
        )}
        {tokenTest.status === 'error' && (
          <div class="folio-notice folio-notice--err">连接验证失败：{tokenTest.message}</div>
        )}
      </div>

      <div class="folio-row">
        <div class="folio-row-text">
          <label class="folio-row-title" for="folio-poll-interval">
            自动同步间隔（分钟）
          </label>
          <div class="folio-row-desc">最小 {MIN_POLL_INTERVAL_MINUTES} 分钟，默认 30 分钟。</div>
        </div>
        <input
          id="folio-poll-interval"
          type="number"
          min={MIN_POLL_INTERVAL_MINUTES}
          step={1}
          class="folio-input folio-input--num"
          disabled={disabled}
          value={pollIntervalMinutes}
          onInput={(e) => {
            const raw = Number((e.target as HTMLInputElement).value);
            onPollIntervalChange(Number.isFinite(raw) ? raw : MIN_POLL_INTERVAL_MINUTES);
          }}
        />
      </div>
    </>
  );
}
