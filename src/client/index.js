window.__ModuleLoader__.load({
  id: 'dsh-context-editor',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    const React = require('react');
    const h = React.createElement;
    const ACTION_SLOT = 'conversation.chat.assistant-actions';
    const ACTION_ID = 'context-editor-manual-prune';

    function commandText(execute, line) {
      if (typeof execute !== 'function') return Promise.reject(new Error('手动裁剪命令服务不可用。'));
      return Promise.resolve(execute(line)).then((execution) => {
        const result = execution && typeof execution === 'object' && 'result' in execution ? execution.result : execution;
        if (result == null) throw new Error('DSH 未返回命令结果；请确认 /context-prune 已注册。');
        if (result.kind === 'error') throw new Error(typeof result.text === 'string' ? result.text : '命令失败。');
        if (result.kind !== 'success') throw new Error('DSH 返回了无法识别的命令结果。');
        return typeof result.text === 'string' ? result.text : '';
      });
    }

    function parsePreview(output) {
      const revisionMatch = /surface:.*?\brevision\s+(\S+)/.exec(output);
      const eligibleMatch = /candidates:\s*\d+\s*·\s*eligible\s+([\d,]+)/.exec(output);
      return {
        output,
        revision: revisionMatch ? revisionMatch[1] : undefined,
        eligible: eligibleMatch ? Number(eligibleMatch[1].replace(/,/g, '')) : 0,
        writeBlocked: /^write gate:\s*blocked\b/m.test(output),
        boundaryUnknown: /^boundary:\s*unknown\b/m.test(output),
      };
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
      const titleId = React.useId();
      const [open, setOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [preview, setPreview] = React.useState(null);
      const [error, setError] = React.useState('');
      const [outcome, setOutcome] = React.useState('');

      const refreshPreview = async (clearOutcome) => {
        setBusy(true);
        setError('');
        if (clearOutcome) setOutcome('');
        try {
          const output = await commandText(props.runPruneCommand, '/context-prune');
          setPreview(parsePreview(output));
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
          setPreview(null);
        } finally { setBusy(false); }
      };

      const openDialog = () => {
        setOpen(true);
        setPreview(null);
        setError('');
        setOutcome('');
        void refreshPreview(false);
      };

      const applyPreview = async () => {
        if (busy || preview === null || preview.revision === undefined
          || preview.eligible <= 0 || preview.writeBlocked || preview.boundaryUnknown) return;
        setBusy(true);
        setError('');
        try {
          // Never attach --force. Host rechecks ownership and revision before writes.
          const output = await commandText(
            props.runPruneCommand,
            '/context-prune apply ' + preview.revision + ' all',
          );
          setOutcome(output);
          const latest = await commandText(props.runPruneCommand, '/context-prune');
          setPreview(parsePreview(latest));
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
          setPreview(null);
        } finally { setBusy(false); }
      };

      const canApply = !running && !busy && preview !== null
        && preview.revision !== undefined && preview.eligible > 0
        && !preview.writeBlocked && !preview.boundaryUnknown;
      const button = h('button', {
        type: 'button',
        className: 'ce-manual-prune-button hover:bg-(--dsw-alias-interactive-bg-hover)',
        title: running ? '会话运行中，暂不可手动裁剪' : '手动裁剪上下文（先预览，再确认）',
        'aria-label': '手动裁剪上下文',
        'aria-haspopup': 'dialog',
        disabled: running,
        onClick: openDialog,
        style: {
          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
          width: 28, height: 28, padding: 6, border: 0, borderRadius: 6,
          color: 'var(--dsw-alias-label-secondary)', background: 'transparent',
          cursor: running ? 'not-allowed' : 'pointer', opacity: running ? 0.45 : 1,
        },
      }, h(ScissorsIcon));
      if (!open) return button;

      const statusText = preview === null ? '正在读取当前上下文并生成预览…'
        : preview.writeBlocked ? '写入保护已阻止提交。当前配置或运行时所有权尚未通过安全检查。'
        : preview.boundaryUnknown ? '交付边界未知，无法安全区分已交付内容；本次提交已禁用。'
        : preview.eligible === 0 ? '当前没有可安全裁剪的候选项。'
        : '预览中有 ' + preview.eligible.toLocaleString('zh-CN') + ' 项符合安全裁剪条件。';

      const overlayStyle = {
        position: 'fixed', inset: 0, zIndex: 10000, display: 'flex',
        alignItems: 'center', justifyContent: 'center', padding: 16,
        background: 'rgba(0,0,0,.42)',
      };
      const panelStyle = {
        width: 'min(720px, calc(100vw - 32px))', maxHeight: 'min(82vh, 760px)',
        display: 'flex', flexDirection: 'column', gap: 12, overflow: 'hidden',
        padding: 18, borderRadius: 12, border: '1px solid var(--dsw-alias-border)',
        color: 'var(--dsw-alias-label-primary)', background: 'var(--dsw-alias-surface)',
        boxShadow: '0 18px 60px rgba(0,0,0,.28)',
      };
      const secondaryButtonStyle = {
        padding: '7px 12px', borderRadius: 7, border: '1px solid var(--dsw-alias-border)',
        color: 'inherit', background: 'transparent', cursor: 'pointer',
      };
      const confirmButtonStyle = {
        ...secondaryButtonStyle, border: 0,
        color: 'var(--dsw-alias-label-on-accent, white)',
        background: canApply ? 'var(--dsw-alias-accent)' : 'var(--dsw-alias-interactive-bg-disabled)',
        cursor: canApply ? 'pointer' : 'not-allowed', opacity: canApply ? 1 : 0.55,
      };
      const dialog = h('div', {
        style: overlayStyle, role: 'presentation',
        onClick: () => { if (!busy) setOpen(false); },
      }, h('section', {
        style: panelStyle, role: 'dialog', 'aria-modal': 'true',
        'aria-labelledby': titleId,
        onClick: (event) => event.stopPropagation(),
      },
      h('header', { style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12 } },
        h('strong', { id: titleId, style: { fontSize: 15 } }, '手动裁剪上下文'),
        h('button', {
          type: 'button', disabled: busy, onClick: () => setOpen(false),
          'aria-label': '关闭', style: secondaryButtonStyle,
        }, '关闭')),
      h('p', { style: { margin: 0, fontSize: 13, color: 'var(--dsw-alias-label-secondary)' } },
        '先读取当前 surface 预览；确认后只提交本次预览中的安全候选。不会使用 --force。'),
      h('div', { role: 'status', style: { fontSize: 13, lineHeight: 1.5 } }, statusText),
      error ? h('div', {
        role: 'alert', style: { padding: 9, borderRadius: 7, whiteSpace: 'pre-wrap', fontSize: 12, color: 'var(--dsw-alias-danger)' },
      }, error) : null,
      outcome ? h('div', {
        role: 'status', style: { padding: 9, borderRadius: 7, whiteSpace: 'pre-wrap', fontSize: 12, background: 'var(--dsw-alias-surface-secondary)' },
      }, outcome) : null,
      preview ? h('pre', {
        style: {
          margin: 0, padding: 10, overflow: 'auto', maxHeight: 260,
          borderRadius: 7, whiteSpace: 'pre-wrap', overflowWrap: 'anywhere',
          fontSize: 11, lineHeight: 1.5, background: 'var(--dsw-alias-surface-secondary)',
        },
      }, preview.output) : null,
      h('footer', { style: { display: 'flex', justifyContent: 'flex-end', gap: 8, flexWrap: 'wrap' } },
        h('button', {
          type: 'button', disabled: busy, onClick: () => { void refreshPreview(true); },
          style: secondaryButtonStyle,
        }, busy ? '处理中…' : '刷新预览'),
        h('button', {
          type: 'button', disabled: !canApply, onClick: () => { void applyPreview(); },
          style: confirmButtonStyle,
        }, preview && preview.eligible > 0
          ? '确认裁剪 ' + preview.eligible.toLocaleString('zh-CN') + ' 项'
          : '确认裁剪'))));

      return h(React.Fragment, null, button, dialog);
    }

    const name = 'dsh-context-editor';
    const inject = ['slots', 'remote', 'remote.commands'];
    function apply(ctx) {
      ctx.slots.inject(ACTION_SLOT, () => ctx.slots.register({
        name: ACTION_SLOT,
        id: ACTION_ID,
        order: Number.MAX_SAFE_INTEGER,
        inject: (sessionId = '') => ({
          runPruneCommand: (line) => {
            if (typeof sessionId !== 'string' || sessionId === '') {
              return Promise.reject(new Error('无法解析当前会话 ID。'));
            }
            return ctx.remote.commands.execute(sessionId, line, []);
          },
        }),
      }, ManualPruneAction));
    }
    module.exports = { name, inject, apply };
    return module.exports;
  }
});
