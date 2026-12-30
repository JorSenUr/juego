import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  StatusBar,
  Alert,
  BackHandler,
} from 'react-native';
import MenuPrincipal from './src/screens/MenuPrincipal';
import Configuracion from './src/screens/Configuracion';
import PantallaJuego from './src/screens/PantallaJuego';
import Puntuaciones from './src/screens/Puntuaciones';
import ReglasJuego from './src/screens/ReglasJuego';
import ConfiguracionPartida from './src/screens/ConfiguracionPartida';
import PartidaActual from './src/screens/PartidaActual';
import SeleccionRol from './src/screens/SeleccionRol'; // <--- IMPORTADO
import ConfiguracionOnline from './src/screens/ConfiguracionOnline';
import { initializeConfig, getCurrentConfig, updateConfig } from './src/utils/gameConfig';
import { isGameInProgress, loadCurrentGame, finalizeCurrentGame, loadReconnectionState, clearReconnectionState } from './src/data/storage';
import { AppState } from 'react-native';
import { soundManager } from './src/utils/soundManager';
import { connectionManager } from './src/utils/connectionManager';

// Definición de pantallas actualizada (Sin SeleccionModoPartida, con SeleccionRol)
type Screen = 'MenuPrincipal' | 'Configuracion' | 'PantallaJuego' | 'Puntuaciones' | 'ReglasJuego' | 'ConfiguracionPartida' | 'SeleccionRol' | 'ConfiguracionOnline' | 'PartidaActual';
type GameMode = 'waiting' | 'playing' | 'scoring' | 'offlineScoring' | 'reviewing';

const App = () => {
  const [currentScreen, setCurrentScreen] = useState<Screen>('MenuPrincipal');
  const [gameMode, setGameMode] = useState<GameMode>('waiting');
  const [screenTitle, setScreenTitle] = useState<string>('Scattergories');
  const [configReturnScreen, setConfigReturnScreen] = useState<Screen>('MenuPrincipal');
  const [gameReturnScreen, setGameReturnScreen] = useState<Screen>('MenuPrincipal');
  const [previousAppState, setPreviousAppState] = useState(AppState.currentState);
  // Cambia cada vez que se navega al menú: lo remonta para que relea el estado de la partida
  const [menuKey, setMenuKey] = useState(0);
  // El jugador ya envió su puntuación online y espera al resto: no se puede volver atrás
  const [scoresSent, setScoresSent] = useState(false);
  // Pantalla actual visible desde el listener global (registrado una sola vez)
  const currentScreenRef = useRef<Screen>('MenuPrincipal');
  currentScreenRef.current = currentScreen;
  // ROUND_START recibido con la pantalla de juego sin montar: se le entrega al montarse
  const pendingRoundStartRef = useRef<any>(null);
  

  useEffect(() => {
    const init = async () => {
      await initializeConfig();

      // ¿Murió el proceso con una partida online en marcha? (spec §10.1)
      // Si hay un snapshot de reconexión RECIENTE, ofrecer reconectar en vez de
      // resetear a ciegas (resetear siempre mataba la reconexión — bug 2/1;
      // no resetear nunca dejaba partidas fantasma — bug 9).
      const RECONNECT_WINDOW_MS = 2 * 60 * 1000;
      const config = getCurrentConfig();
      const persisted = await loadReconnectionState();
      const isFresh = persisted !== null && (Date.now() - persisted.savedAt) < RECONNECT_WINDOW_MS;

      if (isFresh && config.onlineGameInProgress && persisted!.data?.wasConnected) {
        const discardAndReset = async () => {
          await clearReconnectionState();
          await connectionManager.disconnect();
          // Las rondas de la partida online interrumpida pasan al historial: si no,
          // quedarían como una «partida local en curso» que bloquea el menú
          await finalizeCurrentGame();
          await updateConfig({ onlineGameInProgress: false });
          setMenuKey(k => k + 1);
        };

        Alert.alert(
          'Partida online interrumpida',
          'La app se cerró con una partida online en curso. ¿Quieres intentar reconectarte?',
          [
            { text: 'DESCARTAR', style: 'cancel', onPress: discardAndReset },
            {
              text: 'RECONECTAR',
              onPress: async () => {
                connectionManager.restoreReconnectionData(persisted!.data);
                const reconnected = await connectionManager.attemptReconnect();
                if (reconnected) {
                  // La ronda en curso se perdió con el proceso: retomar en el lobby.
                  // El maestro reenviará GAME_START/ROUND_START y todos se resincronizan.
                  connectionManager.updateGameState('waiting');
                  Alert.alert('Reconectado', 'Te has reconectado a la partida.', [
                    { text: 'OK', onPress: () => navigate('PantallaJuego') }
                  ]);
                } else {
                  await discardAndReset();
                  Alert.alert('Sin conexión', 'No se pudo reconectar. La partida se ha descartado.');
                }
              }
            }
          ],
          { cancelable: false }
        );
        return; // no resetear: la decisión queda en manos del usuario
      }

      // Caso normal (sin snapshot o caducado): resetear conexiones al abrir la app
      await clearReconnectionState();
      await connectionManager.disconnect();
      if (config.onlineGameInProgress) {
        // La app se cerró con una partida online a medias y ya no es recuperable:
        // sus rondas pasan al historial en vez de quedar como «partida local en curso»
        await finalizeCurrentGame();
      }
      await updateConfig({ onlineGameInProgress: false });
      setMenuKey(k => k + 1);
    };
    init();
  }, []);

  useEffect(() => {
    const updateTitle = async () => {
      const title = await getScreenTitle(currentScreen);
      setScreenTitle(title);
    };
    updateTitle();
  }, [currentScreen, gameMode]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', async (nextAppState) => {
      // Gestión de sonidos
      if (nextAppState === 'background' || nextAppState === 'inactive') {
        soundManager.muteAll();
        
        // 💾 GUARDAR datos de reconexión ANTES de que se cierren los sockets
        const config = getCurrentConfig();
        if (config.onlineGameInProgress && connectionManager.isConnected()) {
          console.log('💾 App va a background, guardando datos de reconexión...');
          
          // Si somos maestro, avisar a los esclavos y cerrar servidor
          if (config.isMasterDevice) {
            connectionManager.notifyServerGoingAway();
            connectionManager.saveReconnectionState();
            connectionManager.closeServerForBackground();
          } else {
            connectionManager.saveReconnectionState();
          }
        }
      } else if (nextAppState === 'active') {
        soundManager.unmuteAll();
      }
      
      // Reconexión automática cuando vuelve de background
      if (previousAppState.match(/inactive|background/) && nextAppState === 'active') {
        console.log('🔄 App volvió a primer plano, verificando conexión...');
        const config = getCurrentConfig();

        if (config.onlineGameInProgress) {
          // Si el bucle de auto-reconexión ya está en ello, no solapar otra manual
          if (connectionManager.isAutoReconnecting()) {
            console.log('⏭️ Auto-reconexión ya en curso, no se lanza otra manual');
            setPreviousAppState(nextAppState);
            return;
          }
          console.log('🎮 Partida online en curso, intentando reconectar...');
          const reconnected = await connectionManager.attemptReconnect();
          
          if (reconnected) {
            Alert.alert(
              'Reconectado',
              'Te has reconectado a la partida correctamente.',
              [{ text: 'OK' }]
            );
          } else {
            Alert.alert(
              'Error de conexión',
              'No se pudo reconectar a la partida. Verifica tu conexión.',
              [{ text: 'OK' }]
            );
          }
        }
      }
      
      setPreviousAppState(nextAppState);
    });

    return () => {
      subscription.remove();
    };
  }, [previousAppState]);

  // ========== LISTENER GLOBAL PARA GAME FINALIZE (Restaurado con logs y textos originales) ==========
  useEffect(() => {
    const handleEvents = async (event: any) => {
      // LOGS ORIGINALES RESTAURADOS
      // console.log(`👂 App.tsx listener recibió: ${event.type}`);

      if (event.type === 'GAME_FINALIZE') {
        const config = getCurrentConfig();
        
        if (config.isMasterDevice) {
          console.log('🎮 GAME_FINALIZE ignorado (soy maestro)');
          return;
        }
        
        console.log('🎮 GAME_FINALIZE recibido, finalizando partida...');
        
        // Desconectar primero: el maestro cierra los sockets medio segundo después de avisar,
        // y ese cierre no debe verse como una pérdida de conexión
        await connectionManager.disconnect();
        await finalizeCurrentGame();
        await updateConfig({ onlineGameInProgress: false });

        // TEXTO ORIGINAL RESTAURADO
        Alert.alert('Partida Terminada', 'El organizador ha terminado la partida. Tus puntuaciones se han guardado.', [
          { text: 'OK', onPress: () => navigate('MenuPrincipal') }
        ]);
      }
      
      if (event.type === 'PLAYER_LEFT') {
        const config = getCurrentConfig();
        
        // LOGS ORIGINALES RESTAURADOS
        console.log(`🔍 PLAYER_LEFT - isMaster: ${config.isMasterDevice}, onlineGame: ${config.onlineGameInProgress}, playerName: ${event.data.playerName}`);

        // Solo procesar si es maestro y hay partida online
        if (config.isMasterDevice && config.onlineGameInProgress) {
          const remainingPlayers = connectionManager.getConnectedPlayers();

          console.log(`👥 Jugadores restantes: ${remainingPlayers.length} - ${remainingPlayers.join(', ')}`);
          
          // Si solo queda el maestro (1 jugador)
          if (remainingPlayers.length === 1) {
            // TEXTO ORIGINAL RESTAURADO
            Alert.alert(
              'Último jugador desconectado',
              `${event.data.playerName} ha abandonado la partida. Eres el único jugador restante.\n\n¿Quieres terminar la partida?`,
              [
                { text: 'SEGUIR JUGANDO', style: 'cancel' },
                {
                  text: 'TERMINAR PARTIDA',
                  onPress: async () => {
                    // Enviar GAME_FINALIZE (aunque no haya nadie)
                    connectionManager.sendEvent({
                      type: 'GAME_FINALIZE',
                      data: {}
                    });
                    
                    await new Promise(resolve => setTimeout(resolve, 200));
                    await finalizeCurrentGame();
                    await connectionManager.disconnect();
                    await updateConfig({ onlineGameInProgress: false });
                    
                    Alert.alert('Partida Terminada', 'La partida se ha guardado en el historial.', [
                      { text: 'OK', onPress: () => navigate('MenuPrincipal') }
                    ]);
                  }
                }
              ]
            );
          } else {
            // Notificación simple si quedan más jugadores
            Alert.alert('Jugador desconectado', `${event.data.playerName} ha abandonado la partida.`, [
              { text: 'OK' }
            ]);
          }
        }
      }

      // El esclavo no está en la pantalla de juego (menú, puntuaciones, resultados…) y el
      // organizador inicia una ronda: llevarlo a la pantalla de juego con el evento guardado
      if (event.type === 'ROUND_START') {
        const config = getCurrentConfig();
        if (!config.isMasterDevice && config.onlineGameInProgress && currentScreenRef.current !== 'PantallaJuego') {
          pendingRoundStartRef.current = event;
          setGameMode('waiting');
          setCurrentScreen('PantallaJuego');
        }
      }

      if (event.type === 'SHOW_RECONNECTION_MODAL' || event.type === 'CONNECTION_LOST') {
        const config = getCurrentConfig();
        
        // Solo mostrar si somos esclavo
        if (!config.isMasterDevice && config.onlineGameInProgress) {
          Alert.alert(
            'Conexión perdida',
            'El organizador se ha desconectado de la partida.\n\nPídele que te avise cuando esté listo de nuevo.',
            [
              {
                text: 'REINTENTAR',
                onPress: async () => {
                  const reconnected = await connectionManager.manualReconnect();
                  if (reconnected) {
                    Alert.alert('Reconectado', 'Conexión restablecida correctamente.');
                  } else {
                    // Mostrar el modal de nuevo
                    connectionManager.showReconnectionModal();
                  }
                }
              },
              {
                text: 'ABANDONAR PARTIDA',
                style: 'destructive',
                onPress: async () => {
                  await finalizeCurrentGame();
                  await connectionManager.disconnect();
                  await updateConfig({ onlineGameInProgress: false });
                  Alert.alert('Partida abandonada', 'Tus rondas se han guardado en el historial.', [
                    { text: 'OK', onPress: () => navigate('MenuPrincipal') }
                  ]);
                }
              }
            ],
            { cancelable: false }
          );
        }
      }
    };
    
    connectionManager.onEvent(handleEvents);
    console.log('✅ Listener de App.tsx registrado'); // LOG RESTAURADO
    
    return () => {
      connectionManager.removeEventListener(handleEvents);
      console.log('❌ Listener de App.tsx eliminado'); // LOG RESTAURADO
    };
  }, []);

  const navigate = (screen: Screen, options?: { from?: Screen }) => {
    // Si van a Configuración, recordar desde dónde vienen. Sin origen explícito se vuelve
    // al menú: el valor de una visita anterior no debe sobrevivir
    if (screen === 'Configuracion') {
      setConfigReturnScreen(options?.from ?? 'MenuPrincipal');
    }

    // Cada llegada al menú lo remonta para que relea si hay partida en curso
    if (screen === 'MenuPrincipal') {
      setMenuKey(k => k + 1);
    }
    if (screen !== 'PantallaJuego') {
      setScoresSent(false);
    }
    
    // Si van a PantallaJuego desde ConfiguracionPartida o ConfiguracionOnline, recordarlo
    if (screen === 'PantallaJuego' && (currentScreen === 'ConfiguracionPartida' || currentScreen === 'ConfiguracionOnline')) {
      setGameReturnScreen(currentScreen);
    }
    
    setCurrentScreen(screen);
  };

  const goBack = async () => {
    console.log('🎮 Current gameMode:', gameMode, 'Screen:', currentScreen); // LOG RESTAURADO

    // MenuPrincipal: nunca tiene botón atrás
    if (currentScreen === 'MenuPrincipal') {
      return;
    }

    // Configuracion: volver a donde vino
    if (currentScreen === 'Configuracion') {
      setCurrentScreen(configReturnScreen);
      return;
    }

    // PantallaJuego: depende del modo
    if (currentScreen === 'PantallaJuego') {
      if (gameMode === 'scoring') {
        return;
      }
      
      if (gameMode === 'offlineScoring') {
        if (scoresSent) {
          return; // puntuación ya enviada: no hay vuelta atrás
        }
        setGameMode('scoring');
        return;
      }
      
      if (gameMode === 'playing') {
        // TEXTO ORIGINAL RESTAURADO
        Alert.alert(
          '¿ABANDONAR RONDA?',
          '¿Estás seguro de que quieres abandonar la ronda actual?',
          [
            { text: 'CANCELAR', style: 'cancel' },
            { 
              text: 'ABANDONAR', 
              onPress: () => setCurrentScreen('MenuPrincipal')
            }
          ]
        );
        return;
      }
      
      setCurrentScreen('MenuPrincipal');
      return;
    }

    // PartidaActual: ir a PantallaJuego en modo waiting
    if (currentScreen === 'PartidaActual') {
      setGameMode('waiting');
      setCurrentScreen('PantallaJuego');
      return;
    }

    // Lógica nueva de retorno para SeleccionRol
    if (currentScreen === 'SeleccionRol') {
      setCurrentScreen('MenuPrincipal');
      return;
    }

    if (currentScreen === 'ConfiguracionPartida') {
        setCurrentScreen('MenuPrincipal');
        return;
    }

    if (currentScreen === 'ConfiguracionOnline') {
        // Salir del lobby lo cierra de verdad: el maestro apaga el servidor y el esclavo
        // avisa y se desconecta. Sin esto la sesión seguía viva en segundo plano.
        await connectionManager.leaveGame();
        await updateConfig({ onlineGameInProgress: false });
        setCurrentScreen('SeleccionRol');
        return;
    }

    // Todas las demás pantallas: ir a MenuPrincipal
    setMenuKey(k => k + 1);
    setCurrentScreen('MenuPrincipal');
  };

  const getScreenTitle = async (screen: Screen): Promise<string> => {
    switch (screen) {
      case 'MenuPrincipal': return 'Scattergories';
      case 'Configuracion': return 'Configuración';
      case 'PantallaJuego': {
        const config = getCurrentConfig();
        if (config.freeMode) {
          return 'Juego Rápido';
        }
        const currentGame = await loadCurrentGame();
        const roundNumber = currentGame ? currentGame.rounds.length + 1 : 1;
        return `Ronda ${roundNumber}`;
      }
      case 'Puntuaciones': return 'Puntuaciones';
      case 'ReglasJuego': return 'Reglas del Juego';
      case 'ConfiguracionPartida': return 'Juego Local';
      case 'SeleccionRol': return 'Modo Online'; // TITULO NUEVO
      case 'ConfiguracionOnline': return 'Partida Online';
      case 'PartidaActual': return 'Partida Actual';
      default: return 'Scattergories';
    }
  };

  const shouldShowBackButton = (): boolean => {
    if (currentScreen === 'MenuPrincipal') return false;
    
    const config = getCurrentConfig();

    if (currentScreen === 'PantallaJuego' && gameMode === 'playing') return false;
    if (currentScreen === 'PantallaJuego' && gameMode === 'scoring') return false;
    if (currentScreen === 'PantallaJuego' && gameMode === 'offlineScoring' && config.paperMode) return false;
    if (currentScreen === 'PantallaJuego' && gameMode === 'offlineScoring' && scoresSent) return false;

    if (currentScreen === 'PantallaJuego') {
      return gameMode !== 'scoring';
    }
    
    if (currentScreen === 'PartidaActual') return false;

    return true;
  };

  const renderScreen = () => {
    const navigationProps = { navigate, goBack };
    
    return (
      <>
        {currentScreen === 'MenuPrincipal' && <MenuPrincipal key={menuKey} {...navigationProps} />}
        
        {currentScreen === 'Configuracion' && <Configuracion {...navigationProps} />}
        
        {(currentScreen === 'ConfiguracionPartida' || (currentScreen === 'Configuracion' && configReturnScreen === 'ConfiguracionPartida')) && (
          <View style={{ display: currentScreen === 'ConfiguracionPartida' ? 'flex' : 'none', flex: 1 }}>
            <ConfiguracionPartida {...navigationProps} />
          </View>
        )}
        
        {/* Renderizado de SeleccionRol añadido */}
        {currentScreen === 'SeleccionRol' && <SeleccionRol {...navigationProps} />} 
        
        {(currentScreen === 'ConfiguracionOnline' || (currentScreen === 'Configuracion' && configReturnScreen === 'ConfiguracionOnline')) && (
          <View style={{ display: currentScreen === 'ConfiguracionOnline' ? 'flex' : 'none', flex: 1 }}>
            <ConfiguracionOnline {...navigationProps} />
          </View>
        )}
        
        {currentScreen === 'PantallaJuego' && (
          <PantallaJuego
            {...navigationProps}
            onGameModeChange={setGameMode}
            gameMode={gameMode}
            onScoresSentChange={setScoresSent}
            takePendingRoundStart={() => {
              const ev = pendingRoundStartRef.current;
              pendingRoundStartRef.current = null;
              return ev;
            }}
          />
        )}
        
        {currentScreen === 'Puntuaciones' && <Puntuaciones {...navigationProps} />}
        {currentScreen === 'ReglasJuego' && <ReglasJuego {...navigationProps} />}
        {currentScreen === 'PartidaActual' && <PartidaActual {...navigationProps} />}
      </>
    );
  };

  // Botón/gesto «atrás» de Android: mismo comportamiento que el «← Atrás» de la cabecera.
  // En el menú deja salir de la app; donde la cabecera no ofrece atrás, no hace nada.
  useEffect(() => {
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      if (currentScreen === 'MenuPrincipal') {
        return false;
      }
      if (shouldShowBackButton()) {
        goBack();
      }
      return true;
    });
    return () => sub.remove();
  }, [currentScreen, gameMode, scoresSent, configReturnScreen]);

  return (
    <View style={styles.container}>
      <StatusBar backgroundColor="#8B0000" barStyle="light-content" />
      
      <View style={styles.header}>
        {shouldShowBackButton() ? (
          <TouchableOpacity style={styles.backButton} onPress={goBack}>
            <Text style={styles.backButtonText}>← Atrás</Text>
          </TouchableOpacity>
        ) : (
          <View style={styles.headerSpacer} />
        )}
        <Text style={styles.headerTitle}>{screenTitle}</Text>
        <View style={styles.headerSpacer} />
      </View>

      <View style={styles.screenContainer}>
        {renderScreen()}
      </View>
    </View>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#f5f5f5',
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    backgroundColor: '#8B0000',
    paddingHorizontal: 16,
    paddingVertical: 12,
    elevation: 4,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.2,
    shadowRadius: 4,
  },
  backButton: {
    padding: 8,
  },
  backButtonText: {
    color: 'white',
    fontSize: 16,
    fontWeight: 'bold',
  },
  headerTitle: {
    flex: 1,
    color: 'white',
    fontSize: 20,
    fontWeight: 'bold',
    textAlign: 'center',
  },
  headerSpacer: {
    width: 70,
  },
  screenContainer: {
    flex: 1,
  },
});

export default App;