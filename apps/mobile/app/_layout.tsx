import "react-native-gesture-handler";
import type { ParamListBase, StackNavigationState } from "@react-navigation/native";
import {
  createNativeStackNavigator,
  type NativeStackNavigationEventMap,
  type NativeStackNavigationOptions,
} from "@react-navigation/native-stack";
import { withLayoutContext } from "expo-router";
import {
  type NativeStackAdapterOptions,
  withScreenTransitions,
} from "react-native-screen-transitions";
import { StatusBar } from "expo-status-bar";
import { SafeAreaProvider } from "react-native-safe-area-context";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import { StyleSheet, View } from "react-native";
import { HostStoreProvider } from "../src/store";
import { ThemeProvider, useTheme } from "../src/theme";
import { I18nProvider } from "../src/i18n";
import { loadConfig } from "../src/config";
import { useEffect, useRef } from "react";
import * as Camera from "expo-camera";
import * as ImagePicker from "expo-image-picker";
import { DecisionInboxProvider } from "../src/decision-inbox";
import { InAppNotificationBanner } from "../src/components/InAppNotificationBanner";

const NativeStack = createNativeStackNavigator();
const TransitionStack = withScreenTransitions(NativeStack);
type RootStackOptions = NativeStackAdapterOptions<NativeStackNavigationOptions>;
const Stack = withLayoutContext<
  RootStackOptions,
  typeof TransitionStack.Navigator,
  StackNavigationState<ParamListBase>,
  NativeStackNavigationEventMap
>(TransitionStack.Navigator);

function RootNavigator() {
  const { theme } = useTheme();

  return (
    <View style={{ flex: 1, backgroundColor: theme.bg }}>
      <StatusBar style={theme.statusBarStyle ?? "light"} />
      <Stack
        id="root"
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: theme.bg },
          animation: "slide_from_right",
        }}
      >
        <Stack.Screen name="(tabs)" options={{ headerShown: false }} />
        <Stack.Screen name="session" options={{ headerShown: false }} />
        <Stack.Screen name="model-select" options={{ headerShown: false }} />
        <Stack.Screen name="herdr-directories" options={{ headerShown: false }} />
        <Stack.Screen name="herdr-new-session" options={{ headerShown: false }} />
        <Stack.Screen name="pair-scan" options={{ headerShown: false }} />
        <Stack.Screen name="diagnostics" options={{ headerShown: false }} />
      </Stack>
    </View>
  );
}

export default function RootLayout() {
  const permissionsRequested = useRef(false);
  const [, requestCameraPermission] = Camera.useCameraPermissions();

  // 相机与图库权限互相独立；系统通知权限由设置页主动请求。
  useEffect(() => {
    if (permissionsRequested.current) return;
    permissionsRequested.current = true;
    void (async () => {
      try { await requestCameraPermission(); } catch { /* permission prompt unavailable */ }
      try { await ImagePicker.requestMediaLibraryPermissionsAsync(); } catch { /* permission prompt unavailable */ }
    })();
  }, []);

  // 启动即加载持久化配置（设置页参数 / 主题共享加载时机）
  useEffect(() => {
    void loadConfig();
  }, []);

  return (
    <GestureHandlerRootView style={styles.root}>
      <SafeAreaProvider>
        <ThemeProvider>
          <I18nProvider>
            <HostStoreProvider>
              <DecisionInboxProvider>
                <RootNavigator />
                <InAppNotificationBanner />
              </DecisionInboxProvider>
            </HostStoreProvider>
          </I18nProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

const styles = StyleSheet.create({
  root: { flex: 1 },
});
