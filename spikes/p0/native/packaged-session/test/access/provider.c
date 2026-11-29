#include <jni.h>

// Forward private provider calls to the offline JVM fixture.
JNIEXPORT jstring JNICALL Java_dev_klaxon_p0native_LocalProviderPlugin_providerOrigin
  (JNIEnv *env, jobject plugin) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/p0native/AccessTestKt");
    jmethodID origin = (*env)->GetStaticMethodID(env, fixture, "getOrigin", "()Ljava/lang/String;");
    return (*env)->CallStaticObjectMethod(env, fixture, origin);
}

JNIEXPORT jobjectArray JNICALL Java_dev_klaxon_p0native_LocalProviderPlugin_providerSignIn
  (JNIEnv *env, jobject plugin, jbyteArray input, jboolean standalone) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/p0native/AccessTestKt");
    jmethodID reply = (*env)->GetStaticMethodID(env, fixture, "signIn", "([BZ)[Ljava/lang/String;");
    return (*env)->CallStaticObjectMethod(env, fixture, reply, input, standalone);
}

JNIEXPORT jobjectArray JNICALL Java_dev_klaxon_p0native_LocalProviderPlugin_providerRefresh
  (JNIEnv *env, jobject plugin, jstring refresh) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/p0native/AccessTestKt");
    jmethodID reply = (*env)->GetStaticMethodID(env, fixture, "refresh", "(Ljava/lang/String;)[Ljava/lang/String;");
    return (*env)->CallStaticObjectMethod(env, fixture, reply, refresh);
}

JNIEXPORT jboolean JNICALL Java_dev_klaxon_p0native_LocalProviderPlugin_providerSignOut
  (JNIEnv *env, jobject plugin, jstring refresh) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/p0native/AccessTestKt");
    jmethodID revoke = (*env)->GetStaticMethodID(env, fixture, "signOut", "(Ljava/lang/String;)Z");
    return (*env)->CallStaticBooleanMethod(env, fixture, revoke, refresh);
}
