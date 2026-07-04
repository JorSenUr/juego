/**
 * @format
 */

import {AppRegistry} from 'react-native';
import App from './App';
import {name as appName} from './app.json';

// En builds de release, silenciar los logs de depuración (console.error se conserva)
if (!__DEV__) {
  console.log = () => {};
  console.warn = () => {};
}

AppRegistry.registerComponent(appName, () => App);
