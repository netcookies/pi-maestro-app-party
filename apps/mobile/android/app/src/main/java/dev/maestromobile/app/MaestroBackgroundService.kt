package dev.maestromobile.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.IBinder
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

class MaestroBackgroundService : Service() {
  private data class Guard(val id: String, val onUserStop: () -> Unit)

  private var latestStartId: Int? = null
  private var presentedGuardId: String? = null
  private var stopAction: PendingIntent? = null

  companion object {
    private const val CHANNEL_ID = "maestro_background_connection"
    private const val NOTIFICATION_ID = 4739
    private const val ACTION_START = "dev.maestromobile.app.action.START_BACKGROUND_CONNECTION"
    private const val ACTION_STOP = "dev.maestromobile.app.action.STOP_BACKGROUND_CONNECTION"

    // 只在主线程维护当前保活；连接与业务通知仍由 App 负责。
    private var requestedGuard: Guard? = null
    private var runningService: MaestroBackgroundService? = null

    internal fun startGuard(context: Context, guardId: String, onUserStop: () -> Unit) {
      val intent = Intent(context, MaestroBackgroundService::class.java).setAction(ACTION_START)
      ContextCompat.startForegroundService(context, intent)
      requestedGuard = Guard(guardId, onUserStop)
    }

    internal fun stopGuard(guardId: String? = null) {
      if (guardId != null && requestedGuard?.id != guardId) return
      requestedGuard = null
      // 若启动命令尚未送达，留给 onStartCommand 完成前台服务提升后再退出。
      runningService?.let { service -> service.latestStartId?.let { service.stopSelf(it) } }
    }
  }

  override fun onCreate() {
    super.onCreate()
    runningService = this
    createChannel()
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    latestStartId = startId
    val guard = requestedGuard
    if (intent?.action == ACTION_START) {
      startForeground(NOTIFICATION_ID, buildNotification(guard?.id))
      presentedGuardId = guard?.id
    } else if (intent?.action == ACTION_STOP && guard != null && presentedGuardId == guard.id &&
      intent.data?.schemeSpecificPart == guard.id
    ) {
      stopGuard(guard.id)
      guard.onUserStop()
    }
    if (guard == null) stopSelf(startId)
    return START_NOT_STICKY
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onTimeout(startId: Int, fgsType: Int) {
    // 系统收回 dataSync 时间额度不是用户手动停止。
    requestedGuard = null
    stopSelf()
  }

  override fun onDestroy() {
    if (runningService === this) {
      if (requestedGuard?.id == presentedGuardId) requestedGuard = null
      runningService = null
    }
    stopAction?.cancel()
    stopForeground(STOP_FOREGROUND_REMOVE)
    super.onDestroy()
  }

  private fun createChannel() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val channel = NotificationChannel(CHANNEL_ID, getString(R.string.background_guard_channel), NotificationManager.IMPORTANCE_LOW).apply {
      description = getString(R.string.background_guard_channel_description)
      setShowBadge(false)
    }
    getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
  }

  private fun buildNotification(guardId: String?): Notification {
    // PendingIntent 不以 extras 区分身份，使用 data 绑定按钮对应的保活 ID。
    val stop = guardId?.let {
      PendingIntent.getService(
        this,
        1,
        Intent(this, MaestroBackgroundService::class.java).setAction(ACTION_STOP)
          .setData(Uri.fromParts("maestro-background-guard", it, null)),
        PendingIntent.FLAG_IMMUTABLE,
      )
    }
    if (stopAction != stop) stopAction?.cancel()
    stopAction = stop
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(android.R.drawable.stat_notify_sync)
      .setContentTitle(getString(R.string.app_name))
      .setContentText(getString(R.string.background_guard_status))
      .setOngoing(true)
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .apply {
        if (stop != null) addAction(android.R.drawable.ic_menu_close_clear_cancel, getString(R.string.background_guard_stop), stop)
      }
      .build()
  }
}
