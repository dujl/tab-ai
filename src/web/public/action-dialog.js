// Native browser prompts can end fullscreen. Keep confirmations inside the document,
// including those opened over an existing dialog. Callers must recheck mutable state.
let pending = false;
export async function confirmAction(
  title,
  detail,
  dialog = document.getElementById('action-dialog'),
) {
  if (pending || dialog.open) return false;
  pending = true;
  try {
    dialog.querySelector('h2').textContent = title;
    dialog.querySelector('p').textContent = detail;
    dialog.querySelector('.primary').textContent = title;
    // Escape closes the dialog without replacing the previous return value.
    dialog.returnValue = '';
    dialog.showModal();
    await new Promise((resolve) => dialog.addEventListener('close', resolve, { once: true }));
    return dialog.returnValue === 'confirm';
  } finally {
    pending = false;
  }
}
