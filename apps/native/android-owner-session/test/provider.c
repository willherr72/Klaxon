#include <jni.h>

// Forward private provider calls to the offline JVM fixture.
JNIEXPORT jstring JNICALL Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerOrigin
  (JNIEnv *env, jobject plugin) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/v2/ownersession/OwnerSessionTestKt");
    jmethodID origin = (*env)->GetStaticMethodID(env, fixture, "getOrigin", "()Ljava/lang/String;");
    return (*env)->CallStaticObjectMethod(env, fixture, origin);
}

JNIEXPORT jobjectArray JNICALL Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerSignIn
  (JNIEnv *env, jobject plugin, jbyteArray input) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/v2/ownersession/OwnerSessionTestKt");
    jmethodID reply = (*env)->GetStaticMethodID(env, fixture, "signIn", "([B)[Ljava/lang/String;");
    return (*env)->CallStaticObjectMethod(env, fixture, reply, input);
}

JNIEXPORT jobjectArray JNICALL Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerRefresh
  (JNIEnv *env, jobject plugin, jstring refresh) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/v2/ownersession/OwnerSessionTestKt");
    jmethodID reply = (*env)->GetStaticMethodID(env, fixture, "refresh", "(Ljava/lang/String;)[Ljava/lang/String;");
    return (*env)->CallStaticObjectMethod(env, fixture, reply, refresh);
}

JNIEXPORT jboolean JNICALL Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerSignOut
  (JNIEnv *env, jobject plugin, jstring refresh) {
    jclass fixture = (*env)->FindClass(env, "dev/klaxon/v2/ownersession/OwnerSessionTestKt");
    jmethodID revoke = (*env)->GetStaticMethodID(env, fixture, "signOut", "(Ljava/lang/String;)Z");
    return (*env)->CallStaticBooleanMethod(env, fixture, revoke, refresh);
}
