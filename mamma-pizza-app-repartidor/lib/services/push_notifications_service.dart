import 'dart:async';
import 'dart:convert';

import 'package:firebase_core/firebase_core.dart';
import 'package:firebase_messaging/firebase_messaging.dart';
import 'package:flutter/foundation.dart';
import 'package:flutter_local_notifications/flutter_local_notifications.dart';
import 'package:shared_preferences/shared_preferences.dart';

import '../core/api_client.dart';
import '../screens/home_shell.dart';

class PushNotificationsService {
  static const String _channelId = 'mamma_pizza_orders';
  static const String _channelName = 'Pedidos';
  static const String _channelDescription =
      'Actualizaciones de pedidos Mamma Pizza';

  static final FlutterLocalNotificationsPlugin _localNotifications =
      FlutterLocalNotificationsPlugin();
  static bool _firebaseReady = false;
  static String? _currentToken;

  static Future<void> initialize() async {
    try {
      await Firebase.initializeApp();
      _firebaseReady = true;

      const initializationSettings = InitializationSettings(
        android: AndroidInitializationSettings('ic_stat_notification'),
      );
      await _localNotifications.initialize(
        settings: initializationSettings,
        onDidReceiveNotificationResponse: _onLocalNotificationTap,
      );
      await _localNotifications
          .resolvePlatformSpecificImplementation<
            AndroidFlutterLocalNotificationsPlugin
          >()
          ?.createNotificationChannel(
            const AndroidNotificationChannel(
              _channelId,
              _channelName,
              description: _channelDescription,
              importance: Importance.max,
            ),
          );

      FirebaseMessaging.onMessage.listen((message) {
        unawaited(_showForegroundNotification(message));
      });
      FirebaseMessaging.onMessageOpenedApp.listen(_onMessageOpened);

      // Se dispara cuando FCM rota el token (no en el primer token).
      FirebaseMessaging.instance.onTokenRefresh.listen(
        (token) => unawaited(_registerIfSignedIn(token)),
        onError: (Object error, StackTrace stackTrace) {
          debugPrint(
            '[FCM repartidor] Error al renovar el token: $error',
          );
        },
      );

      final initialMessage = await FirebaseMessaging.instance
          .getInitialMessage();
      if (initialMessage != null) {
        _openFromData(initialMessage.data);
      }
    } catch (error, stackTrace) {
      _firebaseReady = false;
      debugPrint('[FCM repartidor] No se pudo inicializar Firebase: $error');
      debugPrintStack(stackTrace: stackTrace);
    }
  }

  /// Pide permiso, obtiene el token FCM y lo registra en el backend.
  static Future<void> syncInstallation() async {
    if (!_firebaseReady) return;

    try {
      final permission = await FirebaseMessaging.instance.requestPermission(
        alert: true,
        badge: true,
        sound: true,
      );
      if (permission.authorizationStatus != AuthorizationStatus.authorized &&
          permission.authorizationStatus != AuthorizationStatus.provisional) {
        debugPrint('[FCM repartidor] Permiso de notificaciones no concedido.');
        return;
      }

      final token = await _obtenerToken();
      if (token == null) {
        debugPrint('[FCM repartidor] No se obtuvo token FCM.');
        return;
      }
      await _registerIfSignedIn(token);
    } catch (error, stackTrace) {
      debugPrint(
        '[FCM repartidor] No se pudo registrar la instalación: $error',
      );
      debugPrintStack(stackTrace: stackTrace);
    }
  }

  /// En iOS, FCM necesita el token APNs antes de poder dar el token FCM.
  static Future<String?> _obtenerToken() async {
    if (defaultTargetPlatform == TargetPlatform.iOS) {
      String? apns;
      for (var i = 0; i < 5 && apns == null; i++) {
        apns = await FirebaseMessaging.instance.getAPNSToken();
        if (apns == null) await Future.delayed(const Duration(seconds: 1));
      }
      if (apns == null) {
        debugPrint('[FCM repartidor] Token APNs no disponible todavía.');
        return null;
      }
    }
    return FirebaseMessaging.instance.getToken();
  }

  /// Llamar al cerrar sesión, ANTES de borrar el token de sesión,
  /// porque el DELETE al backend necesita autenticación.
  static Future<void> unregisterDevice() async {
    if (!_firebaseReady) return;

    try {
      final token = _currentToken ?? await FirebaseMessaging.instance.getToken();

      if (token != null) {
        try {
          await ApiClient.delete('/notificaciones/instalacion', {
            'token': token,
          }).timeout(const Duration(seconds: 10));
        } catch (error, stackTrace) {
          debugPrint(
            '[FCM repartidor] No se pudo retirar la instalación del backend: $error',
          );
          debugPrintStack(stackTrace: stackTrace);
        }
      } else {
        debugPrint(
          '[FCM repartidor] No se encontró token para retirar del backend.',
        );
      }

      await FirebaseMessaging.instance.deleteToken();
      _currentToken = null;
    } catch (error, stackTrace) {
      debugPrint(
        '[FCM repartidor] No se pudo cerrar el registro de notificaciones: $error',
      );
      debugPrintStack(stackTrace: stackTrace);
    }
  }

  static Future<void> _registerIfSignedIn(String token) async {
    _currentToken = token;
    try {
      final preferences = await SharedPreferences.getInstance();
      if (preferences.getString('token') == null) return;
      await _registerToken(token);
    } catch (error, stackTrace) {
      debugPrint('[FCM repartidor] No se pudo registrar el token: $error');
      debugPrintStack(stackTrace: stackTrace);
    }
  }

  static Future<void> _registerToken(String token) async {
    await ApiClient.post('/notificaciones/instalacion', {
      'app': 'repartidor',
      'token': token,
    });
  }

  static Future<void> _showForegroundNotification(RemoteMessage message) async {
    final title = message.notification?.title ?? 'Mamma Pizza';
    final body = message.notification?.body;
    if (body == null || body.isEmpty) return;

    try {
      await _localNotifications.show(
        id:
            message.messageId?.hashCode ??
            DateTime.now().millisecondsSinceEpoch,
        title: title,
        body: body,
        notificationDetails: const NotificationDetails(
          android: AndroidNotificationDetails(
            _channelId,
            _channelName,
            channelDescription: _channelDescription,
            importance: Importance.max,
            priority: Priority.high,
          ),
        ),
        payload: jsonEncode(message.data),
      );
    } catch (error, stackTrace) {
      debugPrint('[FCM repartidor] No se pudo mostrar la notificación: $error');
      debugPrintStack(stackTrace: stackTrace);
    }
  }

  static void _onMessageOpened(RemoteMessage message) {
    _openFromData(message.data);
  }

  static void _onLocalNotificationTap(NotificationResponse response) {
    final payload = response.payload;
    if (payload == null || payload.isEmpty) return;

    try {
      final decoded = jsonDecode(payload);
      if (decoded is! Map) {
        debugPrint(
          '[FCM repartidor] La notificación no contiene datos de navegación válidos.',
        );
        return;
      }
      _openFromData(Map<String, dynamic>.from(decoded));
    } catch (error, stackTrace) {
      debugPrint(
        '[FCM repartidor] No se pudo procesar la notificación: $error',
      );
      debugPrintStack(stackTrace: stackTrace);
    }
  }

  static void _openFromData(Map<String, dynamic> data) {
    if (data['tipo'] == 'asignacion') {
      HomeShell.navigationKey.currentState?.mostrarRuta();
    }
  }
}