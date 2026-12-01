window.__ModuleLoader__.load({
  id: 'dsh-context-editor',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const ACTION_SLOT = 'conversation.chat.assistant-actions';
    const ACTION_ID = 'context-editor-manual-prune';

    async function commandText(execute, sessionId, line) {
      if (typeof execute !== 'function') throw new Error('手动裁剪命令服务不可用。');
      const envelope = await execute(sessionId, line);
      if (envelope == null || typeof envelope !== 'object') {
        throw new Error('DSH 未返回 RemoteResult；请确认 /context-prune 已注册。');
      }
      if (envelope.ok === false) {
        const failure = envelope.error;
        throw new Error(
          failure && typeof failure.message === 'string'
            ? failure.message
            : 'DSH Remote Command 调用失败。',
        );
      }
      const execution = envelope.ok === true ? envelope.value : envelope;
      if (execution == null || typeof execution !== 'object') {
        throw new Error('DSH 未返回命令执行结果。');
      }
      const result = execution.result;
      if (result == null) throw new Error('DSH 未返回命令结果；请确认 /context-prune 已注册。');
      if (result.kind === 'error') throw new Error(typeof result.text === 'string' ? result.text : '命令失败。');
      if (result.kind !== 'success') throw new Error('DSH 返回了无法识别的命令结果。');
      return typeof result.text === 'string' ? result.text : '';
    }

    function ScissorsIcon() {
      return h('svg', {
        width: 16, height: 16, viewBox: '0 0 16 16', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.35, strokeLinecap: 'round',
        strokeLinejoin: 'round', 'aria-hidden': 'true',
      },
      h('circle', { cx: 4, cy: 4, r: 2.1 }),
      h('circle', { cx: 4, cy: 12, r: 2.1 }),
      h('path', { d: 'M5.8 5.2 13.5 13 M5.8 10.8 13.5 3' }));
    }

    function ManualPruneAction(props) {
      const running = props.useSession((snapshot) => snapshot.running);
      const [busy, setBusy] = React.useState(false);
      const [status, setStatus] = React.useState(null);
      const requestLock = React.useRef(false);
      const sessionId = props.sessionId;
      const messageId = props.messageId;

      const onClick = async () => {
        if (running || busy || requestLock.current || typeof sessionId !== 'string' || sessionId === ''
          || typeof messageId !== 'string' || messageId === '') return;
        requestLock.current = true;
        setBusy(true);
        setStatus(null);
        try {
          const output = await commandText(
            props.runPruneCommand,
            sessionId,
            '/context-prune truncate-message ' + messageId,
          );
          setStatus({ kind: 'success', text: output });
        } catch (reason) {
          setStatus({
            kind: 'error',
            text: reason instanceof Error ? reason.message : String(reason),
          });
        } finally {
          requestLock.current = false;
          setBusy(false);
        }
      };

      const title = running
        ? '会话运行中，暂不可截断上下文'
        : busy
          ? '正在截断所选回合之后的上下文…'
          : status !== null
            ? status.text
            : '从该回合结束处截断当前对话上下文；保留该回合及之前内容，移除之后的模型上下文';
      const button = h('button', {
        type: 'button',
        className: 'ce-manual-prune-button hover:bg-(--dsw-alias-interactive-bg-hover)',
        title,
        'aria-label': '从此回合之后截断上下文',
        disabled: running || busy,
        onClick,
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 28, height: 28, padding: 6, border: 0, borderRadius: 6,
          color: status?.kind === 'error' ? 'var(--dsw-alias-danger)' : 'var(--dsw-alias-label-secondary)',
          background: 'transparent',
          cursor: running || busy ? 'not-allowed' : 'pointer',
          opacity: running || busy ? 0.45 : 1,
        },
      }, h(ScissorsIcon));
      return button;
    }

    const name = 'dsh-context-editor';
    const inject = ['slots', 'remote', 'remote.commands'];
    function apply(ctx) {
      ctx.slots.inject(ACTION_SLOT, () => ctx.slots.register({
        name: ACTION_SLOT,
        id: ACTION_ID,
        order: Number.MAX_SAFE_INTEGER,
        inject: () => ({
          runPruneCommand: (sessionId, line) => ctx.remote.commands.execute(sessionId, line, []),
        }),
      }, ManualPruneAction));
    }
    module.exports = { name, inject, apply };
    return module.exports;
  }
});
