import React, { useState, useEffect, useRef } from 'react';
import {
  View,
  Text,
  TextInput,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
  ScrollView,
  Alert,
  Vibration,
} from 'react-native';
import { SCATTERGORIES_VERSIONS, getRandomLetter, getListById, getVersionById, generateRandomList, ScattergoriesList } from '../data/scattergoriesLists';
import { GameTimer } from '../utils/timer';
import { getCurrentConfig } from '../utils/gameConfig';
import { saveGameResult, saveCurrentGameRound, finalizeCurrentGame, loadCurrentGame } from '../data/storage';
import { soundManager } from '../utils/soundManager';
import { updateConfig } from '../utils/gameConfig';
import { connectionManager } from '../utils/connectionManager';


// Guarda el estado actual en gameConfig
const getInitialList = (): ScattergoriesList => {
  try {
    const config = getCurrentConfig();
    if (config.randomMode) {
      return generateRandomList();
    } else {
      // Lógica corregida para leer la lista específica
      const list = getListById(config.selectedVersionId, config.selectedListId);
      if (list) return list;
      
      // Fallbacks por si acaso
      const version = getVersionById(config.selectedVersionId);
      return version?.lists[0] || SCATTERGORIES_VERSIONS[0].lists[0];
    }
  } catch (error) {
    console.log('Error initializing list:', error);
    return SCATTERGORIES_VERSIONS[0].lists[0]; // Fallback absoluto
  }
};



interface PantallaJuegoProps {
  navigate: (screen: 'MenuPrincipal' | 'Configuracion' | 'PantallaJuego' | 'Puntuaciones' | 'ReglasJuego' | 'ConfiguracionPartida' | 'PartidaActual') => void;
  goBack: () => void;
  onGameModeChange?: (mode: 'waiting' | 'playing' | 'scoring' | 'offlineScoring' | 'reviewing') => void;
  gameMode?: 'waiting' | 'playing' | 'scoring' | 'offlineScoring' | 'reviewing';
  // Avisa a App de que la puntuación online ya se envió (para bloquear el «Atrás»)
  onScoresSentChange?: (sent: boolean) => void;
  // Devuelve (y consume) un ROUND_START que llegó con esta pantalla sin montar
  takePendingRoundStart?: () => any;
}

type GameMode = 'waiting' | 'playing' | 'scoring' | 'offlineScoring' | 'reviewing';

const PantallaJuego = ({ navigate, goBack, onGameModeChange, gameMode: gameModeFromApp, onScoresSentChange, takePendingRoundStart }: PantallaJuegoProps) => {

  //ESTADOS Y REFERENCIAS
  const [gameMode, setGameMode] = useState<GameMode>(gameModeFromApp || 'waiting');
  const [currentLetter, setCurrentLetter] = useState<string>('?');
  const [currentList, setCurrentList] = useState(getInitialList);
  const [answers, setAnswers] = useState<string[]>(() => {
    const list = getInitialList();
    return Array(list.categories.length).fill('');
  });
  const [scores, setScores] = useState<number[]>(() => {
    const list = getInitialList();
    return Array(list.categories.length).fill(-1);
  });
  // number tras puntuar; '' mientras el campo está vacío (los inputs trabajan con texto)
  const [playerScores, setPlayerScores] = useState<Array<number | string>>([]);
  const [timeRemaining, setTimeRemaining] = useState<number>(0);
  const [showTimer, setShowTimer] = useState<boolean>(false);
  const [isFirstTime, setIsFirstTime] = useState<boolean>(true);
  const [showListDropdown, setShowListDropdown] = useState<boolean>(false);
  const [openDropdownIndex, setOpenDropdownIndex] = useState<number | null>(null);
  const timerRef = useRef<GameTimer | null>(null);
  const [soundsMuted, setSoundsMuted] = useState<boolean>(getCurrentConfig().soundsMuted);
  const [waitingForScores, setWaitingForScores] = useState<boolean>(false);

  // Indicador de conexión (mejora b) y quién falta por puntuar (mejora c) — solo online
  const [connectedCount, setConnectedCount] = useState<number>(
    connectionManager.getConnectedPlayers().length
  );
  const [linkOk, setLinkOk] = useState<boolean>(true);
  const [pendingScorers, setPendingScorers] = useState<string[]>([]);

  // Refs espejo del estado que necesitan los listeners online registrados una sola vez (deps []).
  // Sin esto, las closures capturan el estado del primer render (bug de closures rancias).
  const currentListRef = useRef(currentList);
  const timeRemainingRef = useRef(timeRemaining);
  useEffect(() => { currentListRef.current = currentList; }, [currentList]);
  useEffect(() => { timeRemainingRef.current = timeRemaining; }, [timeRemaining]);

  // Letras ya jugadas en juego rápido (no persiste rondas, así que se lleva en memoria);
  // en el resto de modos las letras usadas salen de las rondas guardadas (mejora d)
  const freeModeUsedLettersRef = useRef<string[]>([]);
  // Evita guardar dos veces la misma ronda local; se rearma al empezar la siguiente
  const savingRoundRef = useRef(false);

  // Guard de fin de ronda. Doble función: (a) idempotencia — el esclavo online tiene timer
  // local Y recibe TIMER_END del maestro; sin esto la ronda termina dos veces (doble sonido /
  // doble alerta); (b) nace en true ("no hay ronda en marcha") para que un TIMER_END tardío
  // no meta en puntuación, con todo vacío, a quien acaba de reconectar sin haber jugado.
  // Se abre (false) al empezar una ronda: startNewGame / handleRoundStartReceived.
  const roundEndedRef = useRef(true);


  // FUNCIONES Y EFECTOS
  useEffect(() => {
    if (onScoresSentChange) {
      onScoresSentChange(waitingForScores);
    }
  }, [waitingForScores]);

  useEffect(() => {
    initializeGame();
    // El organizador inició la ronda mientras esta pantalla no estaba montada (el esclavo
    // estaba en el menú, en resultados o entrando a la partida): aplicarla ahora
    const pendingRoundStart = takePendingRoundStart ? takePendingRoundStart() : null;
    if (pendingRoundStart) {
      handleRoundStartReceived(pendingRoundStart);
    }
    return () => {
      if (timerRef.current) {
        timerRef.current.stop();
      }
    // Detener sonidos sin reproducir el final
    soundManager.stopTimerSilent();      
    };
  }, []);

  useEffect(() => {
    if (onGameModeChange) {
      onGameModeChange(gameMode);
    }
  }, [gameMode]); // Solo se ejecuta cuando gameMode cambia

  useEffect(() => {
    if (gameModeFromApp && gameModeFromApp !== gameMode) {
      setGameMode(gameModeFromApp);
    }
  }, [gameModeFromApp]);

  // ========== LISTENER PARA MODO ONLINE ==========
  useEffect(() => {
    const config = getCurrentConfig();
    
    // Solo si está en partida online
    if (!config.onlineGameInProgress) return;
    
    const handleOnlineEvents = (event: any) => {

      // Indicador de conexión (mejora b): cualquier tráfico implica enlace vivo;
      // la pérdida se señala con los eventos de caída del maestro
      if (event.type === 'SERVER_GOING_AWAY' || event.type === 'SHOW_RECONNECTION_MODAL') {
        setLinkOk(false);
      } else {
        setLinkOk(true);
      }
      setConnectedCount(connectionManager.getConnectedPlayers().length);

      // Quién falta por puntuar (mejora c) — el maestro tiene el dato en su CM
      if (event.type === 'SCORE_SUBMIT' || event.type === 'PLAYER_LEFT' || event.type === 'ALL_SCORES') {
        setPendingScorers(connectionManager.getPendingScorers());
      }

      if (event.type === 'PLAYER_JOINED') {
        // Solo mostrar alerta si somos maestros
        if (config.isMasterDevice) {
          console.log('🎮 PantallaJuego Maestro procesó evento:', event.type);
          Alert.alert(
            '🔄 Jugador reconectado',
            `${event.data.playerName} se ha reconectado a la partida.`,
            [{ text: 'OK' }]
          );
        }
      }
      
      if (event.type === 'ROUND_START') {
        handleRoundStartReceived(event);
        console.log(`🎮 PantallaJuego procesó evento: ${event.type}`);
      }
      
      if (event.type === 'ALL_SCORES') {
        handleAllScoresReceived(event);
        console.log(`🎮 PantallaJuego procesó evento: ${event.type}`);
      }

      if (event.type === 'TIMER_END') {
        handleTimerEndReceived(event);
        console.log(`🎮 PantallaJuego procesó evento: ${event.type}`);
      }

      if (event.type === 'ROUND_ABANDONED') {
        handleRoundAbandonedReceived();
        console.log(`🎮 PantallaJuego procesó evento: ${event.type}`);
      }
    };
    
    connectionManager.onEvent(handleOnlineEvents);
    
    return () => {
      connectionManager.removeEventListener(handleOnlineEvents);
    };
  }, []); // Solo montar/desmontar

  // ========== HANDLER ROUND_START ==========
  const handleRoundStartReceived = async (event: any) => {
    console.log(`📩 handleRoundStartReceived procesando ROUND_START: ${event.data}`);
    roundEndedRef.current = false; // nueva ronda: rearmar el guard de fin de ronda

    const { letter, listId, versionId, listName, categories, timerDuration, timestamp } = event.data;
    
    try {
      await updateConfig({ 
        selectedVersionId: versionId, 
        selectedListId: listId 
      });
      //console.log(`✅ Config global actualizada por esclavo: versionId=${versionId}, listId=${listId}`);
    } catch (error) {
      console.error("❌ Error al actualizar config global en esclavo:", error);
    }
    
    // 1. Actualizar letra
    setCurrentLetter(letter);
    
    // 2. Actualizar lista (con datos del evento)
    setCurrentList({
      id: listId,
      name: listName,
      categories: categories || []
    });
    
    // 3. Limpiar arrays
    const numCategories = categories?.length || 12;
    setAnswers(Array(numCategories).fill(''));
    setScores(Array(numCategories).fill(-1));
    
    const config = getCurrentConfig();
    setPlayerScores(Array(config.numberOfPlayers).fill(''));
    
    // 4. Calcular delay de red
    // La marca de tiempo viene del reloj del maestro: si los relojes de los dos móviles no
    // coinciden, la resta no mide el retraso de red. Se acota a 0–3 s; el final de ronda
    // lo marca de todos modos el TIMER_END del maestro.
    const delay = Math.min(3000, Math.max(0, Date.now() - timestamp));
    const adjustedDuration = timerDuration - delay;
    
    console.log(`⏱️ Timer: duración=${timerDuration}ms, delay=${delay}ms, ajustado=${adjustedDuration}ms`);
    
    // 5. Crear e iniciar timer sincronizado
    const timerConfig = {
      minMinutes: config.timerMinMinutes,
      maxMinutes: config.timerMaxMinutes,
      showTimer: config.showTimer,
      warningSeconds: config.warningSeconds
    };
    
    timerRef.current = new GameTimer(timerConfig);
    
    // Inyectar duración ajustada directamente
    // (Necesitaremos modificar GameTimer para esto)
    timerRef.current.setDuration(adjustedDuration);
    
    setShowTimer(config.showTimer);
    
    // 6. Iniciar timer
    soundManager.startTimer();
    
    timerRef.current.start(
      (remaining) => setTimeRemaining(remaining),
      () => handleTimeUp(),
      config.warningEnabled 
        ? () => Alert.alert('¡ATENCIÓN!', '¡Quedan pocos segundos!')
        : undefined
    );
    
    // 7. Aviso físico de que la ronda empieza (mejora e): dos pulsos cortos
    Vibration.vibrate([0, 300, 150, 300]);

    // 8. Cambiar a playing
    setGameMode('playing');
    setIsFirstTime(false);

    console.log('✅ ROUND_START procesado correctamente en handleRoundStartReceived');
  };

  const handleRoundAbandonedReceived = () => {
    console.log('📩 handleRoundAbandonedReceived procesando ROUND_ABANDONED');
    roundEndedRef.current = true; // ya no hay ronda en marcha: un TIMER_END tardío se ignora
    
    const config = getCurrentConfig();
    
    // Detener timer y sonidos
    if (timerRef.current) {
      timerRef.current.stop();
    }
    soundManager.stopTimerSilent();
    
    // Volver a waiting (currentListRef evita la closure rancia del primer render)
    const numCats = currentListRef.current.categories.length;
    setGameMode('waiting');
    setCurrentLetter('?');
    setAnswers(Array(numCats).fill(''));
    setScores(Array(numCats).fill(-1));
    setPlayerScores(Array(config.numberOfPlayers).fill(''));

    // Alert opcional
    Alert.alert(
      'Ronda Abandonada',
      'El organizador ha abandonado la ronda actual',
      [{ text: 'OK' }]
    );
    
    console.log('✅ ROUND_ABANDONED procesado en handleRoundAbandonedReceived');
  };

  const handleTimerEndReceived = (event: any) => {
    console.log('📩 handleTimerEndReceived procesando TIMER_END');
    
    const config = getCurrentConfig();
    
    // Guard: si la ronda ya terminó (el timer local del esclavo se adelantó), no repetir
    if (roundEndedRef.current) {
      console.log('⏭️ TIMER_END ignorado: la ronda ya había terminado localmente');
      return;
    }
    roundEndedRef.current = true;

    // Detener timer
    if (timerRef.current) {
      timerRef.current.stop();
    }
    soundManager.stopTimer();

    // Ir a scoring u offlineScoring según config
    if (config.paperMode) {
      setGameMode('offlineScoring');
    } else {
      setGameMode('scoring');
    }

    // Alert opcional
    if (config.endGameAlertEnabled) {
      Alert.alert(config.endGameAlertTitle, '', [{ text: 'PUNTUAR' }]);
    }

    console.log('✅ TIMER_END procesado en handleTimerEndReceived');
  };

  const handleAllScoresReceived = async (event: any) => {
    console.log('📩 handleAllScoresReceived procesando ALL_SCORES:', event.data);

    const config = getCurrentConfig();

    // Solo guardar la ronda si participé en ella: el broadcast también llega a quien
    // acaba de reconectar y mira desde el lobby — su historial no debe contaminarse
    // con rondas ajenas
    const myName = config.playerNames[0];
    const iPlayed = event.data.scores.some((s: any) => s.playerName === myName);
    if (!iPlayed) {
      console.log('⏭️ ALL_SCORES ignorado: no participé en esta ronda');
      return;
    }
    
    // 1. Preparar datos de la ronda con TODAS las puntuaciones
    const currentDate = new Date();
    const dateString = `${currentDate.getDate().toString().padStart(2, '0')}/${(currentDate.getMonth() + 1).toString().padStart(2, '0')}/${currentDate.getFullYear()} - ${currentDate.getHours().toString().padStart(2, '0')}:${currentDate.getMinutes().toString().padStart(2, '0')}`;
    
    // Calcular duración (timeRemainingRef evita la closure rancia del primer render)
    let duration = '0:00';
    if (timerRef.current) {
      const totalDuration = timerRef.current.getDuration();
      const elapsed = totalDuration - timeRemainingRef.current;
      duration = formatTime(elapsed);
    }
    
    const roundData = {
      date: dateString,
      letter: event.data.letter,
      listName: event.data.listName,
      listId: event.data.listId,
      versionId: event.data.versionId,
      players: event.data.scores.map((s: any) => ({
        name: s.playerName,
        score: s.score,
        answers: s.answers
      })),
      duration: duration,
      mode: (config.paperMode ? 'paper' : 'normal') as 'normal' | 'paper' | 'free'
    };
    
    // 2. Guardar ronda localmente
    try {
      await saveCurrentGameRound(roundData);
      console.log('✅ Ronda guardada con todas las puntuaciones');
    } catch (error) {
      console.error('❌ Error al guardar ronda:', error);
    }
    
    // 3. Limpiar estado (currentListRef evita la closure rancia del primer render)
    const numCats = currentListRef.current.categories.length;
    setWaitingForScores(false);
    setGameMode('waiting');
    setCurrentLetter('?');
    setAnswers(Array(numCats).fill(''));
    setScores(Array(numCats).fill(-1));
    setPlayerScores(Array(config.numberOfPlayers).fill(''));

    // 4. Navegar a PartidaActual
    navigate('PartidaActual');
  };

  const initializeGame = () => {
    if (timerRef.current) {
      timerRef.current.stop();
    }
    
    if (isFirstTime) {
      setCurrentLetter('?');
      setGameMode('waiting');
    } else {
      startNewGame();
      return;
    }
    
    // Usar la longitud dinámica de las categorías
    setAnswers(Array(currentList.categories.length).fill(''));
    setScores(Array(currentList.categories.length).fill(-1));
    
    const config = getCurrentConfig();
    setPlayerScores(Array(config.numberOfPlayers).fill(''));
  };

  const startNewGame = async() => {
    roundEndedRef.current = false; // nueva ronda: rearmar el guard de fin de ronda
    savingRoundRef.current = false;
    const gameConfig = getCurrentConfig();

    if (currentList.id !== gameConfig.selectedListId) {
    await updateConfig({ selectedListId: currentList.id });
    //console.log(`💾 Maestro guardó configuración al iniciar ronda: Lista ${currentList.id}`);
  }
    
    const timerConfig = {
      minMinutes: gameConfig.timerMinMinutes,
      maxMinutes: gameConfig.timerMaxMinutes,
      showTimer: gameConfig.showTimer,
      warningSeconds: gameConfig.warningSeconds
    };

    timerRef.current = new GameTimer(timerConfig);
    setShowTimer(gameConfig.showTimer);

    // No repetir letra dentro de la misma partida (mejora d, configurable).
    // Si se agotan las letras disponibles, se reinicia el ciclo completo.
    let letterPool = gameConfig.availableLetters;
    if (gameConfig.avoidRepeatLetters) {
      let usedLetters: string[] = [];
      if (gameConfig.freeMode) {
        usedLetters = freeModeUsedLettersRef.current;
      } else {
        const game = await loadCurrentGame();
        usedLetters = game ? game.rounds.map(r => r.letter) : [];
      }
      const unused = letterPool.filter(l => !usedLetters.includes(l));
      if (unused.length > 0) {
        letterPool = unused;
      } else if (gameConfig.freeMode) {
        freeModeUsedLettersRef.current = []; // ciclo completo agotado: empezar de nuevo
      }
    }

    const letter = getRandomLetter(letterPool);
    if (gameConfig.freeMode) {
      freeModeUsedLettersRef.current.push(letter);
    }
    setCurrentLetter(letter);

    if (gameConfig.onlineGameInProgress && gameConfig.isMasterDevice) {
      const timerDuration = timerRef.current.getDuration(); // Obtener duración calculada
      
      connectionManager.startRound({
        letter: letter,
        listId: currentList.id,
        versionId: gameConfig.selectedVersionId,
        listName: currentList.name,
        categories: currentList.categories,
        timerDuration: timerDuration
      });
      
      console.log('📤 ROUND_START enviado:', { letter, listName: currentList.name, duration: timerDuration });
    }

    setGameMode('playing');
    setIsFirstTime(false);
    
    setAnswers(Array(currentList.categories.length).fill(''));
    setScores(Array(currentList.categories.length).fill(-1));
    setPlayerScores(Array(gameConfig.numberOfPlayers).fill(''));
    
    if (timerRef.current) {
      soundManager.startTimer();
      
      timerRef.current.start(
        (remaining) => setTimeRemaining(remaining),
        () => handleTimeUp(),
        gameConfig.warningEnabled 
          ? () => Alert.alert('¡ATENCIÓN!', '¡Quedan pocos segundos!')
          : undefined
      );
    }
  };

  const startTimer = () => {
    startNewGame();
  };

const handleLetterContainerPress = () => {
    // Si es ESCLAVO en partida ONLINE
    if (!config.isMasterDevice && config.onlineGameInProgress) {
      // NO hacer nada en waiting, esperar ROUND_START
      return;
    }
    
    // Si es ESCLAVO en partida OFFLINE
    if (!config.isMasterDevice && !config.freeMode) {
      if (gameMode === 'waiting') {
        // 1. Si es dispositivo ESCLAVO (y no freeMode)
        if (!config.isMasterDevice && !config.freeMode) {
          // Solo funciona en waiting para ir a scoring
          if (gameMode === 'waiting') {
            if (config.paperMode) {
              setGameMode('offlineScoring');
            } else {
              setGameMode('scoring');
            }
          }
          return; // ← SALIR AQUÍ, no ejecutar el resto
        }
      }
      return;
    }
    // 2. Si llegamos aquí, es MAESTRO o freeMode
    // → TODO EL CÓDIGO ACTUAL SE MANTIENE IGUAL
    if (gameMode === 'waiting') {
      startTimer();
    } else if (gameMode === 'playing') {
      handleManualTimeUp();
    } else if (gameMode === 'reviewing') {
      initializeGame();
    }
  };

  const handleTimeUp = () => {
    // Guard: esclavo online con timer local + TIMER_END del maestro → procesar el fin una sola vez
    if (roundEndedRef.current) {
      console.log('⏭️ handleTimeUp ignorado: la ronda ya había terminado');
      return;
    }
    roundEndedRef.current = true;

    // DETENER EL TEMPORIZADOR
    if (timerRef.current) {
      timerRef.current.stop();
    }

    // Detener sonidos
    soundManager.stopTimer();
    const config = getCurrentConfig();


    // Enviar TIMER_END si online y maestro
    if (config.onlineGameInProgress && config.isMasterDevice) {
      connectionManager.endTimer();
    }

    
    // Modo libre: volver directamente a waiting
    if (config.freeMode) {
      setGameMode('waiting');
      setCurrentLetter('?');
      if (config.endGameAlertEnabled) {
        Alert.alert(
          config.endGameAlertTitle,
          '',
          [{ text: 'OK' }]
        );
      }
      return;
    }
    
    // Modo papel y boli: ir a offlineScoring
    if (config.paperMode) {
      setGameMode('offlineScoring');
      connectionManager.updateGameState('scoring');
      if (config.endGameAlertEnabled) {
        Alert.alert(
          config.endGameAlertTitle,
          '',
          [{ text: 'PUNTUAR' }]
        );
      }
      return;
    }
    
    // Modo normal: ir a scoring por categorías
    setGameMode('scoring');
    connectionManager.updateGameState('scoring');
    if (config.endGameAlertEnabled) {
      Alert.alert(
        config.endGameAlertTitle,
        '',
        [{ text: 'PUNTUAR' }]
      );
    }
  };

  const handleManualTimeUp = () => {
    Alert.alert(
      '¿QUÉ DESEAS HACER?',
      'Puedes terminar el tiempo ahora o abandonar esta ronda',
      [
        { text: 'CANCELAR', style: 'cancel' },
        {
          text: 'ABANDONAR RONDA',
          style: 'destructive',
          onPress: () => {
            // Detener timer y sonidos
            if (timerRef.current) {
              timerRef.current.stop();
            }
            soundManager.stopTimerSilent();
            
            // Volver a waiting
            setGameMode('waiting');
            setCurrentLetter('?');
            setAnswers(Array(currentList.categories.length).fill(''));
            setScores(Array(currentList.categories.length).fill(-1));
            const config = getCurrentConfig();
            setPlayerScores(Array(config.numberOfPlayers).fill(''));
            roundEndedRef.current = true; // ya no hay ronda en marcha
            if (config.onlineGameInProgress && config.isMasterDevice) {
              // Devuelve el estado de red a waiting en ambos lados y avisa a los esclavos
              connectionManager.abandonRound();
            }
          }
        },
        {
          text: 'TERMINAR TIEMPO',
          onPress: () => handleTimeUp()
        }
      ]
    );
  };


  const updateAnswer = (index: number, text: string) => {
    const config = getCurrentConfig(); // <-- FIX: Obtener config fresca
    
    // Condición idéntica a la que usaremos en la prop 'editable'
    const isEditable = gameMode === 'playing' || 
                      (gameMode === 'waiting' && !config.isMasterDevice && !config.onlineGameInProgress);

    if (isEditable) {
      const newAnswers = [...answers];
      newAnswers[index] = text;
      setAnswers(newAnswers);
    }
  };

  const updateScore = (index: number, score: number) => {
    const newScores = [...scores];
    newScores[index] = score;
    setScores(newScores);
  };

  const updatePlayerScore = (playerIndex: number, score: string) => {
    const numScore = parseInt(score) || 0;
    const newPlayerScores = [...playerScores];
    newPlayerScores[playerIndex] = numScore;
    setPlayerScores(newPlayerScores);
  };

  const getTotalScore = (): number => {
    return scores.reduce((total, score) => {
      return total + (score >= 0 ? score : 0);
    }, 0);
  };

  const handleFinishScoring = () => {
    const config = getCurrentConfig();
    
    // Pre-rellenar la puntuación del jugador 1 con su puntuación calculada
    //const initialScores = [...playerScores];
    const initialScores = Array(config.numberOfPlayers).fill('');
    initialScores[0] = getTotalScore();
    setPlayerScores(initialScores);
    
    // Ir a offlineScoring (reutilizamos la pantalla existente)
    setGameMode('offlineScoring');
  };

  const handleSaveScore = async () => {
    const config = getCurrentConfig();
    
    // ========== MODO ONLINE ==========
    if (config.onlineGameInProgress) {
      const myScore = config.paperMode
        ? (Number(playerScores[0]) || 0)   // En papel: puntuación introducida ('' → 0)
        : getTotalScore();                 // Normal: calculada
      const myAnswers = config.paperMode
        ? []                               // En papel: sin respuestas
        : [...answers];                    // Normal: todas las respuestas

      // Enviar SCORE_SUBMIT al maestro (una sola vez; submitScore además ignora duplicados)
      connectionManager.submitScore(config.playerNames[0], myScore, myAnswers);
      console.log('📤 SCORE_SUBMIT enviado:', {
        playerName: config.playerNames[0],
        score: myScore,
        answersCount: myAnswers.length,
      });

      // Esperar a que el maestro recopile y devuelva ALL_SCORES
      setWaitingForScores(true);
      // El submit propio del maestro no genera evento: refrescar la lista aquí (mejora c)
      setPendingScorers(connectionManager.getPendingScorers());
      return;
    }

    // ========== MODO OFFLINE ==========
    const currentDate = new Date();
    const dateString = `${currentDate.getDate().toString().padStart(2, '0')}/${(currentDate.getMonth() + 1).toString().padStart(2, '0')}/${currentDate.getFullYear()} - ${currentDate.getHours().toString().padStart(2, '0')}:${currentDate.getMinutes().toString().padStart(2, '0')}`;
    
    let playersData: Array<{ name: string; score: number; answers?: string[] }> = [];
    let gameMode: 'normal' | 'paper' | 'free' = 'normal';
    
    if (config.freeMode) {
      gameMode = 'free';
    } else if (config.paperMode) {
      gameMode = 'paper';
      playersData = config.playerNames.slice(0, config.numberOfPlayers).map((name, index) => ({
        name,
        score: Number(playerScores[index]) || 0,
        answers: []
      }));
    } else {
      gameMode = 'normal';
      playersData = config.playerNames.slice(0, config.numberOfPlayers).map((name, index) => ({
        name,
        score: index === 0 ? getTotalScore() : (Number(playerScores[index]) || 0),
        answers: index === 0 ? [...answers] : []
      }));
    }
    
    // Calcular duración del juego
    let duration = '0:00';
    if (timerRef.current) {
      const totalDuration = timerRef.current.getDuration();
      const elapsed = totalDuration - timeRemaining;
      duration = formatTime(elapsed);
    }
    
    const roundData = {
      date: dateString,
      letter: currentLetter,
      listName: currentList.name,
      listId: currentList.id,
      versionId: config.selectedVersionId,
      players: playersData,
      duration: duration,
      mode: gameMode
    };
    
    // Solo guardar si NO es modo libre
    if (!config.freeMode) {
      // Dos toques rápidos en «GUARDAR» guardaban la ronda dos veces
      if (savingRoundRef.current) {
        return;
      }
      savingRoundRef.current = true;
      try {
        await saveCurrentGameRound(roundData);
        
        console.log('Ronda guardada exitosamente en historial y partida actual');
      } catch (error) {
        console.error('Error al guardar la ronda:', error);
        Alert.alert(
          'Error',
          'No se pudo guardar la ronda. Por favor, intenta de nuevo.',
          [{ text: 'OK' }]
        );
        savingRoundRef.current = false;
        return;
      }
    }
    
    // Mostrar mensaje de confirmación
    if (config.paperMode || !config.freeMode) {
      Alert.alert(
        'Puntuación guardada',
        'La ronda ha sido registrada.',
        [
          {
      text: 'TERMINAR PARTIDA',
      style: 'destructive',
      onPress: () => {
        Alert.alert(
          'Partida Terminada',
          'La partida se ha guardado en el historial.',
          [{ 
            text: 'OK',
            onPress: async () => {
              await finalizeCurrentGame();
              navigate('Puntuaciones');
            }
          }]
        );
      }
    },

    { 
      text: 'NUEVA RONDA', 
      onPress: () => {
        setGameMode('waiting');
        setCurrentLetter('?');
        setAnswers(Array(currentList.categories.length).fill(''));
        setScores(Array(currentList.categories.length).fill(-1));
        setPlayerScores(Array(config.numberOfPlayers).fill(''));
      }
    },
    { text: 'VER RESULTADOS', onPress: () => navigate('PartidaActual') }
      ]);
    }
  };

  const toggleMute = async () => {
    const newMutedState = !soundsMuted;
    setSoundsMuted(newMutedState);
    await updateConfig({ soundsMuted: newMutedState });
    
    if (newMutedState) {
      soundManager.muteAll();
    } else {
      soundManager.unmuteAll();
    }
  };

  const handleListChange = (listId: number) => {
    const config = getCurrentConfig();
    const newList = getListById(config.selectedVersionId, listId);
    if (newList && gameMode === 'waiting') {
      setCurrentList(newList);
      // Ajustar arrays a la nueva longitud
      setAnswers(Array(newList.categories.length).fill(''));
      setScores(Array(newList.categories.length).fill(-1));
      setShowListDropdown(false);
    }
  };

  const generateNewRandomList = () => {
    if (gameMode === 'waiting') {
      const newList = generateRandomList();
      setCurrentList(newList);
      // Ajustar arrays a la nueva longitud
      setAnswers(Array(newList.categories.length).fill(''));
      setScores(Array(newList.categories.length).fill(-1));
    }
  };

  const toggleListDropdown = () => {
    if (gameMode === 'waiting') {
      setShowListDropdown(!showListDropdown);
    }
  };

  const getContainerColor = (): string => {
    // Esclavo en waiting → Naranja
    if (!config.isMasterDevice && !config.freeMode && gameMode === 'waiting') {
      return '#FF8C00';
    }
    
    // Resto de casos (maestro)
    if (gameMode === 'waiting') return '#8B0000';
    if (gameMode === 'playing') return '#228B22';
    if (gameMode === 'scoring' || gameMode === 'offlineScoring') return '#FF8C00';
    return '#8B0000';
  };

  const formatTime = (ms: number): string => {
    const totalSeconds = Math.floor(ms / 1000);
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return `${minutes}:${seconds.toString().padStart(2, '0')}`;
  };

  const handleForceAllScores = () => {
    Alert.alert(
      'Forzar Continuación',
      '¿Quieres continuar sin esperar a todos los jugadores?\n\nLos jugadores que no han enviado su puntuación recibirán 0 puntos.',
      [
        { text: 'CANCELAR', style: 'cancel' },
        {
          text: 'FORZAR',
          style: 'destructive',
          onPress: () => {
            // El connectionManager debe enviar ALL_SCORES con lo que tenga
            connectionManager.forceAllScores();
          }
        }
      ]
    );
  };

  const config = getCurrentConfig();
  const currentVersion = getVersionById(config.selectedVersionId);

  return (
    <SafeAreaView style={styles.container}>
      <TouchableOpacity 
        style={[
          styles.letterContainer, 
          { backgroundColor: getContainerColor() },
        ]}
        onPress={handleLetterContainerPress}
        disabled={!config.isMasterDevice && config.onlineGameInProgress}
      >

        {((config.isMasterDevice || config.freeMode) || 
          (config.onlineGameInProgress && !config.isMasterDevice)) && 
          <Text style={styles.letter}>{currentLetter}</Text>
        }
        {gameMode === 'waiting' && (
          <>
            {(config.isMasterDevice || config.freeMode) ? (
              <Text style={styles.statusText}>PULSA PARA COMENZAR</Text>
            ) : (              
              // MODO ONLINE ESCLAVO
              config.onlineGameInProgress ? (
                <Text style={[styles.statusText, { fontSize: 14, textAlign: 'center'  }]}>
                  ESPERANDO A QUE EL ORGANIZADOR COMIENCE LA RONDA
                </Text>
              ) : (
              <>
                <Text style={[styles.statusText, { fontSize: 14, textAlign: 'center' }]}>
                  LA LETRA Y EL TEMPORIZADOR SÓLO SE MOSTRARÁN EN EL DISPOSITIVO PRINCIPAL
                </Text>
                <Text style={[styles.statusText, { marginTop: 12, fontSize: 14, textAlign: 'center' }]}>
                  PULSA AQUÍ PARA INTRODUCIR LAS PUNTUACIONES CUANDO ACABE EL TIEMPO
                </Text>
              </>
              )
            )}
          </>
        )}
        {gameMode === 'playing' && config.isMasterDevice && (
          <Text style={styles.statusText}>PULSA PARA TERMINAR </Text>
        )}
        {gameMode === 'scoring' && (
          <Text style={styles.statusText}>PUNTUANDO: {getTotalScore()} PUNTOS</Text>
        )}
        {gameMode === 'offlineScoring' && (
          <>
            <Text>{"\n"}</Text>
            <Text style={styles.statusText}>PUNTUANDO...</Text>
            <Text>{"\n"}</Text>
          </>
        )}
        {gameMode === 'reviewing' && (
          <View style={styles.reviewingContainer}>
            <Text style={styles.statusText}>PULSA PARA NUEVA LETRA</Text>
          </View>
        )}
        {showTimer && gameMode === 'playing' &&
          ((config.isMasterDevice || config.freeMode) ||
          (config.onlineGameInProgress && !config.isMasterDevice)) && (
          <Text style={styles.timer}>{formatTime(timeRemaining)}</Text>
        )}
      </TouchableOpacity>

      {/* Indicador de conexión (mejora b) — solo en partida online */}
      {config.onlineGameInProgress && (
        <View style={styles.connectionBar}>
          <Text style={styles.connectionText}>
            {linkOk ? '🟢' : '🔴'}{' '}
            {config.isMasterDevice
              ? `${connectedCount} ${connectedCount === 1 ? 'jugador conectado' : 'jugadores conectados'}`
              : linkOk
                ? 'Conectado al organizador'
                : 'Conexión perdida'}
          </Text>
        </View>
      )}

      <ScrollView style={styles.content}>
        {/* MODO PAPEL Y BOLI: Puntuaciones simples por jugador */}
        {gameMode === 'offlineScoring' && (
          <View style={styles.offlineScoringContainer}>
            {waitingForScores ? (
              // Indicador de espera (modo online)
              <View>
                <Text style={styles.offlineScoringTitle}>⏳ ESPERANDO A OTROS JUGADORES...</Text>
                <Text style={[styles.offlineScoringTitle, { fontSize: 14, marginTop: 10, fontWeight: 'normal' }]}>
                  Tu puntuación ha sido enviada
                </Text>

                {/* Quién falta por puntuar (mejora c) — dato que solo tiene el maestro */}
                {config.isMasterDevice && pendingScorers.length > 0 && (
                  <Text style={[styles.offlineScoringTitle, { fontSize: 14, marginTop: 6, fontWeight: 'normal' }]}>
                    Faltan: {pendingScorers.join(', ')}
                  </Text>
                )}

                {/* NUEVO: Botón solo para maestro */}
                {config.isMasterDevice && (
                  <TouchableOpacity 
                    style={[styles.saveButton, { backgroundColor: '#FF8C00', marginTop: 20 }]}
                    onPress={handleForceAllScores}
                  >
                    <Text style={styles.saveButtonText}>⚠️ FORZAR CONTINUACIÓN</Text>
                  </TouchableOpacity>
                )}
              </View>
            ) : (
              // UI normal
              <>
                <Text style={styles.offlineScoringTitle}>INTRODUCE LAS PUNTUACIONES</Text>
                {config.playerNames.slice(0, config.numberOfPlayers).map((name, index) => {
                  // En modo online, solo mostrar MI puntuación (índice 0)
                  if (config.onlineGameInProgress && index !== 0) {
                    return null;
                  }
                  
                  return (
                    <View key={index} style={styles.playerScoreRow}>
                      <Text style={styles.playerScoreName}>{name}:</Text>
                      {index === 0 && !config.paperMode ? (
                        // Jugador 1 en modo normal: no editable
                        <View style={styles.playerScoreInputDisabled}>
                          <Text style={styles.playerScoreTextDisabled}>
                            {playerScores[0]?.toString() || '0'}
                          </Text>
                        </View>
                      ) : (
                        // Demás jugadores o modo papel: editable
                        <TextInput
                          style={styles.playerScoreInput}
                          value={playerScores[index]?.toString() || ''}
                          onChangeText={(text) => updatePlayerScore(index, text)}
                          keyboardType="numeric"
                          placeholder=""
                        />
                      )}
                    </View>
                  );
                })}
                <TouchableOpacity style={styles.saveButton} onPress={handleSaveScore}>
                  <Text style={styles.saveButtonText}>GUARDAR PUNTUACIÓN</Text>
                </TouchableOpacity>
              </>
            )}
          </View>
        )}

        {/* RESTO DE MODOS: Mostrar categorías */}
        {gameMode !== 'offlineScoring' && (
          <View style={styles.categoriesContainer}>
            {config.randomMode ? (
              <TouchableOpacity 
                style={styles.listTitleContainer}
                onPress={generateNewRandomList}
                disabled={gameMode !== 'waiting'}
              >
                <Text style={styles.listTitle}>{currentList.name.toUpperCase()}</Text>
                <Text style={styles.generateText}>PULSA PARA GENERAR NUEVA</Text>
              </TouchableOpacity>
            ) : (
              <>
                <TouchableOpacity 
                  style={styles.listTitleContainer}
                  onPress={toggleListDropdown}
                  disabled={gameMode !== 'waiting'}
                >
                  <Text style={styles.listTitle}>{currentList.name.toUpperCase()}</Text>
                  <Text style={styles.dropdownArrow}>{showListDropdown ? '▲' : '▼'}</Text>
                </TouchableOpacity>

                {showListDropdown && currentVersion && (
                  <View style={styles.dropdown}>
                    {currentVersion.lists.map((list: ScattergoriesList) => (
                      <TouchableOpacity
                        key={list.id}
                        style={[
                          styles.dropdownItem,
                          currentList.id === list.id && styles.selectedDropdownItem
                        ]}
                        onPress={() => handleListChange(list.id)}
                      >
                        <Text style={[
                          styles.dropdownText,
                          currentList.id === list.id && styles.selectedDropdownText
                        ]}>
                          {list.name.toUpperCase()}
                        </Text>
                      </TouchableOpacity>
                    ))}
                  </View>
                )}
              </>
            )}
            
            {currentList.categories.map((category: string, index: number) => (
              <View key={index} style={styles.categoryRowFlat}>
                <View style={styles.categoryLine}>
                  <Text style={styles.categoryNumber}>{index + 1}.</Text>
                  <Text style={styles.categoryText}>{category.toUpperCase()}</Text>
                  
                  {gameMode === 'scoring' && (
                    <View style={styles.scoreDropdownSimple}>
                      <TouchableOpacity
                        style={styles.scoreButton}
                        onPress={() => setOpenDropdownIndex(openDropdownIndex === index ? null : index)}
                      >
                        <Text style={styles.scoreButtonText}>
                          {scores[index] === -1 ? 0 : scores[index]}
                        </Text>
                      </TouchableOpacity>
                      
                      {openDropdownIndex === index && (
                        <View style={styles.scoreOptions}>
                          {[3, 2, 1, 0].map(value => (
                            <TouchableOpacity
                              key={value}
                              style={[styles.scoreOption, value === 3 && { borderRightWidth: 0 }]}
                              onPress={() => {
                                updateScore(index, value);
                                setOpenDropdownIndex(null);
                              }}
                            >
                              <Text style={styles.scoreOptionText}>{value}</Text>
                            </TouchableOpacity>
                          ))}
                        </View>
                      )}
                    </View>
                  )}
                </View>
                
                {!config.paperMode && !config.freeMode && (gameMode === 'waiting' || gameMode === 'playing') && (
                  <TextInput
                    style={styles.answerInputFlat}
                    value={answers[index]}
                    onChangeText={(text) => updateAnswer(index, text)}
                    editable={
                      gameMode === 'playing' || 
                      (gameMode === 'waiting' && !config.isMasterDevice && !config.onlineGameInProgress)
                      //(gameMode === 'waiting' && !config.isMasterDevice)
                    }
                  />
                )}
                                
                {gameMode === 'scoring' && !config.paperMode && (
                  <Text style={styles.answerTextFlat}>
                    {answers[index] || '(sin respuesta)'}
                  </Text>
                )}
              </View>
            ))}
          </View>
        )}

        {gameMode === 'scoring' && (
          <View style={styles.confirmContainer}>
            <TouchableOpacity 
              style={styles.confirmButton} 
              onPress={handleFinishScoring}
            >
              <Text style={styles.confirmButtonText}>
                CONTINUAR ({getTotalScore()} puntos)
              </Text>
            </TouchableOpacity>
          </View>
        )}

        <View style={styles.buttonContainer} />
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#F5F5F5',
  },
  content: {
    flex: 1,
    paddingHorizontal: 16,
    paddingBottom: 16,
  },
  letterContainer: {
    backgroundColor: '#8B0000',
    padding: 20,
    borderRadius: 12,
    alignItems: 'center',
    marginHorizontal: 16,
    marginTop: 8,
    marginBottom: 8,
  },
  letter: {
    fontSize: 72,
    fontWeight: 'bold',
    color: '#FFFFFF',
    fontFamily: 'sans-serif',
  },
  statusText: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#FFFFFF',
    marginTop: 8,
    fontFamily: 'sans-serif',
  },
  reviewingContainer: {
    alignItems: 'center',
  },
  timer: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#FFFFFF',
    marginTop: 10,
    fontFamily: 'sans-serif',
  },
  connectionBar: {
    alignItems: 'center',
    marginHorizontal: 16,
    marginBottom: 4,
  },
  connectionText: {
    fontSize: 12,
    color: '#666',
    fontFamily: 'Roboto',
  },
  offlineScoringContainer: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 20,
    marginTop: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 4,
  },
  offlineScoringTitle: {
    fontSize: 20,
    fontWeight: 'bold',
    color: '#8B0000',
    textAlign: 'center',
    marginBottom: 20,
    fontFamily: 'Roboto',
  },
  playerScoreRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginBottom: 16,
  },
  playerScoreName: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#333',
    flex: 1,
    fontFamily: 'Roboto',
  },
  playerScoreInput: {
    borderWidth: 2,
    borderColor: '#D2691E',
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    fontSize: 18,
    fontWeight: 'bold',
    backgroundColor: '#FFFFFF',
    color: '#000000',
    width: 100,
    textAlign: 'center',
    fontFamily: 'Roboto',
  },
  saveButton: {
    backgroundColor: '#8B0000',
    paddingVertical: 16,
    paddingHorizontal: 24,
    borderRadius: 8,
    alignItems: 'center',
    marginTop: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 6,
    elevation: 8,
  },
  saveButtonText: {
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: 'bold',
    fontFamily: 'Roboto',
  },
  categoriesContainer: {
    backgroundColor: '#FFFFFF',
    borderRadius: 12,
    padding: 16,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 4,
  },
  listTitleContainer: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    marginBottom: 20,
    paddingVertical: 8,
    paddingHorizontal: 12,
    backgroundColor: '#F5F5F5',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#DDD',
  },
  listTitle: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#8B0000',
    fontFamily: 'Roboto',
    flex: 1,
    textAlign: 'center',
  },
  generateText: {
    fontSize: 10,
    fontWeight: 'bold',
    color: '#8B0000',
    fontFamily: 'Roboto',
    opacity: 0.7,
  },
  dropdownArrow: {
    fontSize: 16,
    color: '#8B0000',
    fontWeight: 'bold',
    marginLeft: 8,
    fontFamily: 'Roboto',
  },
  dropdown: {
    backgroundColor: '#FFFFFF',
    borderRadius: 8,
    borderWidth: 1,
    borderColor: '#8B0000',
    marginBottom: 20,
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 2 },
    shadowOpacity: 0.1,
    shadowRadius: 4,
    elevation: 6,
  },
  dropdownItem: {
    paddingVertical: 12,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
    borderBottomColor: '#E0E0E0',
  },
  selectedDropdownItem: {
    backgroundColor: '#8B0000',
  },
  dropdownText: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#333',
    fontFamily: 'Roboto',
    textAlign: 'center',
  },
  selectedDropdownText: {
    color: '#FFFFFF',
  },
  categoryRowFlat: {
    marginBottom: 12,
  },
  categoryLine: {
    flexDirection: 'row',
    alignItems: 'center',
    marginBottom: 8,
  },
  categoryNumber: {
    fontSize: 16,
    fontWeight: 'bold',
    color: '#8B0000',
    width: 30,
    fontFamily: 'serif',
  },
  categoryText: {
    fontSize: 14,
    fontWeight: 'bold',
    color: '#333',
    flex: 1,
    fontFamily: 'serif',
    marginLeft: 8,
  },
  answerInputFlat: {
    borderWidth: 1,
    borderColor: '#E0E0E0',
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 8,
    fontSize: 14,
    fontWeight: 'bold',
    backgroundColor: '#FFFFFF',
    color: '#000000',
    fontFamily: 'Roboto',
    marginTop: 4,
  },
  answerTextFlat: {
    fontSize: 14,
    color: '#666',
    fontStyle: 'italic',
    marginTop: 4,
    fontFamily: 'Roboto',
  },
  scoreDropdownSimple: {
    position: 'relative',
  },
  scoreButton: {
    backgroundColor: '#F0F0F0',
    borderWidth: 2,
    borderColor: '#CCC',
    borderRadius: 6,
    paddingHorizontal: 12,
    paddingVertical: 6,
    marginLeft: 8,
    minWidth: 40,
    alignItems: 'center',
  },
  scoreButtonText: {
    fontSize: 14,
    fontWeight: 'bold',
    color: '#333',
    fontFamily: 'Roboto',
  },
  scoreOptions: {
    position: 'absolute',
    right: 40,
    top: 0,
    flexDirection: 'row',
    backgroundColor: '#F0F0F0',
    borderWidth: 2,
    borderColor: '#888',
    borderRadius: 6,
    zIndex: 1000,
  },
  scoreOption: {
    paddingVertical: 6,
    paddingHorizontal: 12,
    borderRightWidth: 1,
    borderRightColor: '#CCC',
    minWidth: 30,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scoreOptionText: {
    fontSize: 14,
    fontWeight: 'bold',
    color: '#333',
    fontFamily: 'Roboto',
    textAlign: 'center',
  },
  confirmContainer: {
    padding: 16,
  },
  confirmButton: {
    backgroundColor: '#8B0000',
    paddingVertical: 16,
    paddingHorizontal: 24,
    borderRadius: 8,
    alignItems: 'center',
    shadowColor: '#000',
    shadowOffset: { width: 0, height: 4 },
    shadowOpacity: 0.3,
    shadowRadius: 6,
    elevation: 8,
  },
  confirmButtonText: {
    color: '#FFFFFF',
    fontSize: 16,
    fontWeight: 'bold',
    fontFamily: 'Roboto',
  },
  buttonContainer: {
    marginTop: 20,
    marginBottom: 20,
  },
  playerScoreInputDisabled: {
    borderWidth: 2,
    borderColor: '#999',
    backgroundColor: '#E0E0E0',
    borderRadius: 8,
    paddingHorizontal: 16,
    paddingVertical: 10,
    width: 100,
    alignItems: 'center',
    justifyContent: 'center',
  },
  playerScoreTextDisabled: {
    fontSize: 18,
    fontWeight: 'bold',
    color: '#666',
    fontFamily: 'Roboto',
    textAlign: 'center',
  },
  letterContainerDisabled: {
    opacity: 0.5,
  },
});

export default PantallaJuego;