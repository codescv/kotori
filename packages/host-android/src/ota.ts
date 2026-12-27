import { registerPlugin } from '@capacitor/core';
import type { KotoriOtaPlugin } from '@kotori/ui';

export const NativeOta = registerPlugin<KotoriOtaPlugin>('KotoriOta');

export {
  getOtaStatus,
  getOtaSyncDisplay,
  initWebOta,
  notifyOtaAppReady,
  OTA_BOOT_SYNC_DELAY_MS,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  subscribeOtaStatus,
  syncOtaInBackground,
  type KotoriOtaPlugin,
  type OtaListenerHandle,
  type OtaReadyResult,
  type OtaStatus,
  type OtaSyncDisplay,
  type OtaSyncPhase,
  type OtaSyncResult,
  type OtaSyncState,
} from '@kotori/ui';
