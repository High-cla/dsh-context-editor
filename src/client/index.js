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

    function parsePreview(output) {
      const revisionMatch = /surface:.*?\brevision\s+(\S+)/.exec(output);
      const eligibleMatch = /candidates:\s*\d+\s*·\s*eligible\s+([\d,]+)/.exec(output);
      // The default Host preview lists every eligible candidate with its
      // delivery flag. Only eligible + undelivered entries can be applied
      // without --force; delivered candidates stay visible but not actionable.
      const undeliveredEligible = output.split(/\r?\n/).filter((line) =>
        /\beligible\s+·\s+undelivered\s*$/.test(line),
      ).length;
      return {
        output,
        revision: revisionMatch ? revisionMatch[1] : undefined,
        eligible: eligibleMatch ? Number(eligibleMatch[1].replace(/,/g, '')) : 0,
        undeliveredEligible,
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
      const sessionId = props.sessionId;
      const titleId = React.useId();
      const [open, setOpen] = React.useState(false);
      const [busy, setBusy] = React.useState(false);
      const [targetSessionId, setTargetSessionId] = React.useState(null);
      const [preview, setPreview] = React.useState(null);
      const [error, setError] = React.useState('');
      const [outcome, setOutcome] = React.useState('');

      const refreshPreview = async (clearOutcome) => {
        if (typeof targetSessionId !== 'string' || targetSessionId === '') {
          setError('尚未创建裁剪分支副本。请关闭窗口后重新点击。');
          return;
        }
        setBusy(true);
        setError('');
        if (clearOutcome) setOutcome('');
        try {
          const output = await commandText(props.runPruneCommand, targetSessionId, '/context-prune');
          setPreview(parsePreview(output));
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
          setPreview(null);
        } finally { setBusy(false); }
      };

      const openDialog = async () => {
        if (running || busy || typeof sessionId !== 'string' || sessionId === '') return;
        setOpen(true);
        setBusy(true);
        setTargetSessionId(null);
        setPreview(null);
        setError('');
        setOutcome('');
        let createdId;
        try {
          // This is DSH's native non-navigating branch helper. It creates and
          // catalogs a child Session, but deliberately does not call openSession.
          try {
            createdId = await props.forkWithoutOpening(sessionId, (id) => { createdId = id; });
          } catch (reason) {
            // The Host may create the child before a title increment fails.
            // If onCreated already supplied its identity, keep using that child.
            if (typeof createdId !== 'string') throw reason;
            setOutcome('分支副本已创建，但自动标题更新失败；仍会在该副本中继续预览。');
          }
          setTargetSessionId(createdId);
          const output = await commandText(props.runPruneCommand, createdId, '/context-prune');
          setPreview(parsePreview(output));
          setOutcome((current) => current || '已创建未打开的分支副本。当前对话保持不变；确认后只裁剪该副本。');
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
          setPreview(null);
          if (typeof createdId === 'string') setTargetSessionId(createdId);
        } finally { setBusy(false); }
      };

      const applyPreview = async () => {
        if (busy || typeof targetSessionId !== 'string' || preview === null
          || preview.revision === undefined || preview.undeliveredEligible <= 0
          || preview.writeBlocked || preview.boundaryUnknown) return;
        setBusy(true);
        setError('');
        try {
          // The child Session is the forked copy. The source remains untouched.
          // Never attach --force; Host rechecks ownership and revision before writes.
          const output = await commandText(
            props.runPruneCommand,
            targetSessionId,
            '/context-prune apply ' + preview.revision + ' all',
          );
          setOutcome('分支副本裁剪完成；当前仍停留在原对话。副本可在会话列表中稍后打开。\\n' + output);
          const latest = await commandText(props.runPruneCommand, targetSessionId, '/context-prune');
          setPreview(parsePreview(latest));
        } catch (reason) {
          setError(reason instanceof Error ? reason.message : String(reason));
          setPreview(null);
        } finally { setBusy(false); }
      };

      const canApply = !running && !busy && typeof targetSessionId === 'string'
        && preview !== null && preview.revision !== undefined && preview.undeliveredEligible > 0
        && !preview.writeBlocked && !preview.boundaryUnknown;
      const button = h('button', {
        type: 'button',
        className: 'ce-manual-prune-button hover:bg-(--dsw-alias-interactive-bg-hover)',
        title: running ? '会话运行中，暂不可手动裁剪' : '在不切换当前对话的分支副本中手动裁剪',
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

      const statusText = preview === null
        ? (targetSessionId === null ? '正在创建不切换当前对话的分支副本…' : '正在读取分支副本的上下文预览…')
        : preview.writeBlocked ? '写入保护已阻止提交。当前配置或运行时所有权尚未通过安全检查。'
        : preview.boundaryUnknown ? '交付边界未知，无法安全区分已交付内容；本次提交已禁用。'
        : preview.undeliveredEligible === 0
          ? '候选项均已交付给模型；为保护缓存前缀，不会使用 --force，因此本次没有可执行的安全裁剪。原对话未被修改。'
          : '预览中有 ' + preview.undeliveredEligible.toLocaleString('zh-CN') + ' 项未交付候选可以安全裁剪。';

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
        '先创建当前会话的分支副本，但不会切换或打开它。预览与确认都作用于副本；原对话保持不变。'),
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
          type: 'button', disabled: busy || targetSessionId === null,
          onClick: () => { void refreshPreview(true); },
          style: secondaryButtonStyle,
        }, busy ? '处理中…' : '刷新预览'),
        h('button', {
          type: 'button', disabled: !canApply, onClick: () => { void applyPreview(); },
          style: confirmButtonStyle,
        }, preview && preview.undeliveredEligible > 0
          ? '确认裁剪副本 ' + preview.undeliveredEligible.toLocaleString('zh-CN') + ' 项'
          : '确认裁剪'))));

      return h(React.Fragment, null, button, dialog);
    }

    const name = 'dsh-context-editor';
    const inject = ['slots', 'remote', 'remote.commands', 'uiWorkspace'];
    function apply(ctx) {
      ctx.slots.inject(ACTION_SLOT, () => ctx.slots.register({
        name: ACTION_SLOT,
        id: ACTION_ID,
        order: Number.MAX_SAFE_INTEGER,
        inject: () => ({
          forkWithoutOpening: (sessionId, onCreated) => ctx.uiWorkspace.forkSession(sessionId, onCreated),
          runPruneCommand: (sessionId, line) => ctx.remote.commands.execute(sessionId, line, []),
        }),
      }, ManualPruneAction));
    }
    module.exports = { name, inject, apply };
    return module.exports;
  }
});