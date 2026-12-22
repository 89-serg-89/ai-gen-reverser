// Этап 8.4: типы Studio для просмотра извлечённых данных.
// ROM-полей (romPath/romFile) здесь нет: Studio работает только с производными
// ассетами, Base Pack и Project.

export interface StudioManifestHeader {
  name?: string;
  domesticName?: string;
  overseasName?: string;
}

export interface StudioManifestGraphics {
  status?: string;
  error?: string;
  titleScreenPath?: string;
  palettePath?: string;
}

export interface StudioManifestSoundDriver {
  driver: string;
  confidence: string;
  savedPath?: string;
}

export interface StudioManifestMusicTrack {
  key: string;
  title?: string;
  midiPath: string;
  noteCount: number;
  durationSeconds: number;
}

export interface StudioManifestSound {
  status?: string;
  driverError?: string;
  musicError?: string;
  driver?: StudioManifestSoundDriver;
  tracks?: StudioManifestMusicTrack[];
}

export interface StudioManifestLogicFunction {
  key?: string;
  name: string;
  address: string;
  endAddress: string;
  filePath: string;
}

export interface StudioManifestLogic {
  status?: string;
  error?: string;
  functions?: StudioManifestLogicFunction[];
}

export interface StudioManifest {
  schemaVersion: 1;
  game: string;
  ok?: boolean;
  header?: StudioManifestHeader;
  graphics?: StudioManifestGraphics;
  sound?: StudioManifestSound;
  logic?: StudioManifestLogic;
  assets?: unknown[];
  warnings?: string[];
}
