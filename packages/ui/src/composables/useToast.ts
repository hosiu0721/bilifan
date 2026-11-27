import { ref } from 'vue';

export type ToastLevel = 'info' | 'ok' | 'warn' | 'err';

export interface ToastState {
  visible: boolean;
  message: string;
  level: ToastLevel;
}

export function useToast() {
  const toast = ref<ToastState>({ visible: false, message: '', level: 'info' });
  let timer: ReturnType<typeof setTimeout> | null = null;

  function show(message: string, level: ToastLevel = 'info', duration = 3200): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    toast.value = { visible: true, message, level };
    timer = setTimeout(() => {
      toast.value = { ...toast.value, visible: false };
      timer = null;
    }, duration);
  }

  function dismiss(): void {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    toast.value = { ...toast.value, visible: false };
  }

  return { toast, show, dismiss };
}
