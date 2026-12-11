function renderProposals(container) {
  // Proposal review lives inline in the main chat scroll — no separate scrollable panel.
  if (!state.proposals.length) return;
  const wrap = document.createElement('div');
  wrap.className = 'proposals';
  const pending = state.proposals.filter((proposal) => proposal.status === 'pending');

  const header = document.createElement('div');
  header.className = 'proposal-section-header';
  const title = document.createElement('strong');
  title.textContent = 'Proposed changes · not written yet';
  header.appendChild(title);
  if (pending.length > 1) {
    const actions = document.createElement('div');
    actions.className = 'proposal-batch-actions';
    actions.append(
      button('Accept all', 'primary small', () => vscode.postMessage({ type: 'acceptAll' })),
      button('Reject all', 'secondary small', () => vscode.postMessage({ type: 'rejectAll' }))
    );
    header.appendChild(actions);
  }
  wrap.appendChild(header);

  for (const proposal of state.proposals) {
    const card = document.createElement('article');
    card.className = `proposal ${proposal.status}`;
    const top = document.createElement('div');
    top.className = 'proposal-top';
    const filePath = document.createElement('div');
    filePath.className = 'proposal-path';
    filePath.textContent = proposal.path;
    const badge = document.createElement('span');
    badge.className = `badge ${proposal.kind}`;
    badge.textContent = `${proposal.kind} · ${proposal.status}`;
    top.append(filePath, badge);
    const reason = document.createElement('div');
    reason.className = 'proposal-reason';
    reason.textContent = proposal.reason || 'Vectra-proposed change';
    const actions = document.createElement('div');
    actions.className = 'proposal-actions';
    actions.appendChild(button('View diff', 'secondary', () => vscode.postMessage({ type: 'showDiff', id: proposal.id })));
    if (proposal.status === 'pending') {
      actions.append(
        button('Accept', 'primary', () => vscode.postMessage({ type: 'accept', id: proposal.id })),
        button('Reject', 'danger-outline', () => vscode.postMessage({ type: 'reject', id: proposal.id }))
      );
    } else if (proposal.status === 'accepted') {
      actions.appendChild(button('Undo', 'danger-outline', () => vscode.postMessage({ type: 'undo', id: proposal.id })));
    }
    card.append(top, reason, actions);
    wrap.appendChild(card);
  }
  if (!pending.length) {
    wrap.appendChild(button('Clear reviewed changes', 'secondary wide', () => vscode.postMessage({ type: 'clearCompleted' })));
  }
  container.appendChild(wrap);
}
