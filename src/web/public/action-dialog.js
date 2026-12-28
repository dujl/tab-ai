// Native browser prompts can end fullscreen. Keep confirmations inside the document,
// including those opened over an existing dialog. Callers must recheck mutable state.
let pending = false;
export async function confirmAction(
  title,
  detail,
  dialog = document.getElementById('action-dialog'),
) {
  return (await chooseAction({ title, detail, primary: title }, dialog)) === 'primary';
}

export async function chooseAction(
  { title, detail, primary, secondary, cancel = '取消' },
  dialog = document.getElementById('action-dialog'),
) {
  if (pending || dialog.open) return 'cancel';
  const secondaryButton = dialog.querySelector('#action-secondary');
  const cancelButton = dialog.querySelector('[value="cancel"]');
  pending = true;
  try {
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('p').textContent = detail;
    dialog.querySelector('.primary').textContent = primary;
    if (cancelButton) cancelButton.textContent = cancel;
    if (secondaryButton) {
      secondaryButton.textContent = secondary || '';
      secondaryButton.hidden = !secondary;
    }
    // Escape closes the dialog without replacing the previous return value.
    dialog.returnValue = '';
    dialog.showModal();
    await new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
    if (dialog.returnValue === 'confirm') return 'primary';
    if (secondary && dialog.returnValue === 'secondary') return 'secondary';
    return 'cancel';
  } finally {
    if (secondaryButton) secondaryButton.hidden = true;
    if (cancelButton) cancelButton.textContent = '取消';
    pending = false;
  }
}
