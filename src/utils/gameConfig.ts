// Configuración global del juego

import { saveConfig, loadConfig, resetConfig as resetStorageConfig } from '../data/storage';

export interface GameConfig {
  // Timer settings
  timerMinMinutes: number;
  timerMaxMinutes: number;
  showTimer: boolean;
  warningEnabled: boolean;
  warningSeconds: number;
  
  // Alert settings
  endGameAlertEnabled: boolean;
  endGameAlertTitle: string;
  
  // Player settings
  numberOfPlayers: number;
  playerNames: string[];
  favoritePlayers: string[]; 
  
  // Game settings
  selectedVersionId: string;
  selectedListId: number;
  freeMode: boolean;
  paperMode: boolean;
  randomMode: boolean;
  isMasterDevice: boolean;
  onlineGameInProgress: boolean;
  lastServerIdentifier: string;
  
  // Letters settings
  availableLetters: string[];
  avoidRepeatLetters: boolean; // no repetir letra dentro de la misma partida

  // Ajustes propios del esclavo guardados mientras dura una partida online (en la que
  // rigen los del organizador); se restauran al terminar la partida
  slaveBackup: Partial<GameConfig> | null;

  // Sound settings
  soundTimerEnabled: boolean;
  soundEndEnabled: boolean;
  soundsMuted: boolean;

}

// Configuración por defecto
export const DEFAULT_CONFIG: GameConfig = {
  // Timer (duración real de juego; rango aleatorio entre min y max)
  timerMinMinutes: 3,
  timerMaxMinutes: 4,
  showTimer: true,
  warningEnabled: false,
  warningSeconds: 30,
  
  // Alerts
  endGameAlertEnabled: true,
  endGameAlertTitle: 'TIEMPO TERMINADO',
  
  // Players
  numberOfPlayers: 2,
  playerNames: ['Jugador 1', 'Jugador 2'],
  favoritePlayers: [],
  
  // Game
  selectedVersionId: 'original_1988',
  selectedListId: 1,
  freeMode: false,
  paperMode: false,
  randomMode: false,
  isMasterDevice: true,
  onlineGameInProgress: false,
  lastServerIdentifier: '',
  
  // Letters (letras por defecto sin las difíciles K, Q, W, X, Y, Z)
  availableLetters: ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J', 'L', 'M', 'N', 'O', 'P', 'R', 'S', 'T', 'U', 'V'],
  avoidRepeatLetters: true,
  slaveBackup: null,

  // Sound settings
  soundTimerEnabled: true,
  soundEndEnabled: true,
  soundsMuted: false,

};

// Configuración actual (en memoria)
let currentConfig: GameConfig = { ...DEFAULT_CONFIG };

// Inicializar configuración desde AsyncStorage
export const initializeConfig = async (): Promise<GameConfig> => {
  currentConfig = await loadConfig();
  return currentConfig;
};

export const getCurrentConfig = (): GameConfig => {
  return { ...currentConfig };
};

export const updateConfig = async (newConfig: Partial<GameConfig>): Promise<void> => {
  currentConfig = { ...currentConfig, ...newConfig };
  // Fin de la partida online: el esclavo recupera sus propios ajustes
  if (newConfig.onlineGameInProgress === false && currentConfig.slaveBackup) {
    currentConfig = { ...currentConfig, ...currentConfig.slaveBackup, slaveBackup: null };
  }
  await saveConfig(currentConfig);
};

export const resetConfigToDefault = async (): Promise<void> => {
  // Se resetean los ajustes, no los datos: nombres, favoritos e identificador se conservan
  currentConfig = {
    ...DEFAULT_CONFIG,
    playerNames: currentConfig.playerNames,
    numberOfPlayers: currentConfig.numberOfPlayers,
    favoritePlayers: currentConfig.favoritePlayers,
    lastServerIdentifier: currentConfig.lastServerIdentifier,
    isMasterDevice: currentConfig.isMasterDevice,
  };
  await resetStorageConfig();
  await saveConfig(currentConfig);
};