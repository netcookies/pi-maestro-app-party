package dev.maestromobile.app

import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.UiThreadUtil
import java.lang.ref.WeakReference
import java.util.UUID

class MaestroBackgroundRuntimeModule(context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
  override fun getName() = "MaestroBackgroundRuntime"

  @ReactMethod
  fun startBackgroundGuard(guardId: String, promise: Promise) = changeService(promise, "background_service_start_failed") {
    val reactContext = reactApplicationContext
    val contextRef = WeakReference(reactContext)
    MaestroBackgroundService.startGuard(reactContext, guardId) {
      val context = contextRef.get()
      if (context?.hasActiveReactInstance() == true) {
        context.emitDeviceEvent("MaestroBackgroundGuardStopped", guardId)
      }
    }
  }

  @ReactMethod
  fun stopBackgroundGuard(guardId: String, promise: Promise) = changeService(promise, "background_service_stop_failed") {
    MaestroBackgroundService.stopGuard(guardId)
  }

  @ReactMethod
  fun startBackgroundService(url: String, token: String?, promise: Promise) {
    // 旧桥接签名仅为兼容，服务永远不接收主机地址或凭证。
    startBackgroundGuard(UUID.randomUUID().toString(), promise)
  }

  @ReactMethod
  fun stopBackgroundService(promise: Promise) = changeService(promise, "background_service_stop_failed") {
    MaestroBackgroundService.stopGuard()
  }

  private fun changeService(promise: Promise, code: String, action: () -> Unit) {
    // 与 Service 生命周期使用同一线程，旧保活的清理不能停止新保活。
    UiThreadUtil.runOnUiThread {
      try {
        action()
        promise.resolve(null)
      } catch (error: Exception) {
        promise.reject(code, error)
      }
    }
  }
}
