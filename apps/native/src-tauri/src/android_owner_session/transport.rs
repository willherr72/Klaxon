use crate::{
    android_owner_contract::{entered_credentials, MAX_INPUT_BYTES, UNAVAILABLE},
    refresh_response::{self, Grant},
};
use jni::{
    objects::{JByteArray, JObject, JObjectArray, JString},
    sys::{jboolean, jobjectArray, jstring},
    JNIEnv,
};
use serde_json::{json, Value};

#[path = "../../../../../spikes/p0/native/src-tauri/src/provider_http.rs"]
mod provider_http;
#[path = "../../../../../spikes/p0/native/src-tauri/src/provider_tls.rs"]
mod provider_tls;

fn mutation(path: &str, args: Value) -> Result<Vec<u8>, &'static str> {
    let (status, body) = provider_http::post_mutation(
        concat!(env!("KLAXON_PLANNER_ORIGIN"), "/api/mutation"),
        &json!({"path": path, "format": "convex_encoded_json", "args": [args]}),
        true,
        provider_tls::configure,
    )?;
    if status != 200 {
        return Err("retry-required");
    }
    Ok(body)
}

// Private JNI for the session worker. Grant tuples never cross Tauri IPC.
#[no_mangle]
pub extern "system" fn Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerOrigin(
    env: JNIEnv<'_>,
    _plugin: JObject<'_>,
) -> jstring {
    env.new_string(super::ORIGIN)
        .map_or(std::ptr::null_mut(), JString::into_raw)
}

#[no_mangle]
pub extern "system" fn Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerSignIn(
    mut env: JNIEnv<'_>,
    _plugin: JObject<'_>,
    input: JByteArray<'_>,
) -> jobjectArray {
    let result = (|| {
        if env.get_array_length(&input).map_err(|_| UNAVAILABLE)? > MAX_INPUT_BYTES as i32 {
            return Err(UNAVAILABLE);
        }
        let mut bytes = env.convert_byte_array(input).map_err(|_| UNAVAILABLE)?;
        let credentials = entered_credentials(&bytes);
        bytes.fill(0);
        let body = mutation("auth:signInWithUsernamePassword", json!(credentials?))?;
        refresh_response::decode_complete_sign_in(&body)
            .map(Some)
            .map_err(|_| UNAVAILABLE)
    })();
    grant_reply(&mut env, result)
}

fn refresh_args(env: &mut JNIEnv<'_>, refresh: JString<'_>) -> Result<Value, &'static str> {
    let token: String = env.get_string(&refresh).map_err(|_| UNAVAILABLE)?.into();
    if token.trim().is_empty() {
        return Err(UNAVAILABLE);
    }
    Ok(json!({"refreshToken": token}))
}

#[no_mangle]
pub extern "system" fn Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerRefresh(
    mut env: JNIEnv<'_>,
    _plugin: JObject<'_>,
    refresh: JString<'_>,
) -> jobjectArray {
    let result = (|| {
        let body = mutation("auth:refreshSession", refresh_args(&mut env, refresh)?)?;
        refresh_response::decode(&body).map_err(|_| UNAVAILABLE)
    })();
    grant_reply(&mut env, result)
}

#[no_mangle]
pub extern "system" fn Java_dev_klaxon_v2_ownersession_OwnerSessionPlugin_providerSignOut(
    mut env: JNIEnv<'_>,
    _plugin: JObject<'_>,
    refresh: JString<'_>,
) -> jboolean {
    refresh_args(&mut env, refresh)
        .and_then(|args| mutation("auth:signOut", args))
        .is_ok_and(|body| refresh_response::acknowledged_sign_out(200, &body))
        .into()
}

fn grant_reply(env: &mut JNIEnv<'_>, result: Result<Option<Grant>, &'static str>) -> jobjectArray {
    let fields: &[&str] = match &result {
        Ok(Some(grant)) => &[
            "grant",
            &grant.access_token,
            &grant.refresh_token,
            &grant.user_id,
        ],
        Ok(None) => &["no-session"],
        Err("retry-required") => &["retry-required"],
        // Nothing reached the server. The session may wait for the network and send it again.
        Err("offline") => &["offline"],
        Err(_) => &[UNAVAILABLE],
    };
    let reply = (|| {
        let array = env
            .new_object_array(fields.len() as i32, "java/lang/String", JObject::null())
            .ok()?;
        for (index, field) in fields.iter().enumerate() {
            env.set_object_array_element(&array, index as i32, env.new_string(field).ok()?)
                .ok()?;
        }
        Some(array)
    })();
    reply.map_or(std::ptr::null_mut(), JObjectArray::into_raw)
}
