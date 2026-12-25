import { registerPlugin } from '@capacitor/core';
import type { KotoriOtaPlugin } from '@kotori/ui';

export const NativeOta = registerPlugin<KotoriOtaPlugin>('KotoriOta');

export {
  getOtaStatus,
  initWebOta,
  notifyOtaAppReady,
  OTA_BOOT_SYNC_DELAY_MS,
  OTA_ERROR_RETRY_BACKOFF_MS,
  OTA_FOREGROUND_SYNC_COOLDOWN_MS,
  resetOtaClientState,
  resetOtaToBundled,
  syncOtaInBackground,
  type KotoriOtaPlugin,
  type OtaReadyResult,
  type OtaStatus,
  type OtaSyncResult,
  type OtaSyncState,
} from '@kotori/ui';
