let pendingVersion = 0;
let prompting = false;

export function receiveUpdatePrompt() {
  if (typeof window === 'undefined' || prompting) return;
  const version = window.pickcodePendingAppVersion;
  if (!Number.isSafeInteger(version) || version <= 0) return;
  delete window.pickcodePendingAppVersion;
  prompting = true;
  uni.showModal({
    title: '发现新版本',
    content: '取件码助手有新版本可用，是否查看更新内容？',
    confirmText: '查看更新',
    cancelText: '稍后',
    fail: () => uni.showToast({ title: '发现新版，请在“我的”中检查更新', icon: 'none' }),
    success({ confirm }) {
      if (!confirm) return;
      pendingVersion = version;
      uni.switchTab({
        url: '/pages/my/index',
        success: () => uni.$emit('open-app-update'),
        fail: () => {
          pendingVersion = 0;
          uni.showToast({ title: '请在“我的”中检查更新', icon: 'none' });
        },
      });
    },
    complete() {
      prompting = false;
      receiveUpdatePrompt();
    },
  });
}

export function openPendingUpdate(panel) {
  if (!pendingVersion || !panel) return;
  const version = pendingVersion;
  pendingVersion = 0;
  panel.open(version);
}
