type Reply = Result<(u16, Vec<u8>), &'static str>;

// Convex signs `iat` with its own clock. A rotated grant arrives after the issuer has redeemed its
// predecessor, so a few seconds of local clock lag must not discard the successor.
const MAX_ISSUER_CLOCK_LEAD_SECONDS: u64 = 30;

#[derive(Deserialize)]
struct Header {
    alg: String,
}

#[derive(Deserialize)]
struct Claims {
    sub: String,
    aud: String,
    iss: String,
    iat: u64,
    exp: u64,
}

fn claims(bearer: &str) -> Result<Claims, &'static str> {
    let mut parts = bearer.split('.');
    let (Some(header), Some(payload), Some(signature), None) =
        (parts.next(), parts.next(), parts.next(), parts.next())
    else {
        return Err(UNAVAILABLE);
    };
    if [header, payload, signature]
        .iter()
        .any(|part| part.is_empty())
    {
        return Err(UNAVAILABLE);
    }
    // Convex verifies signatures. Native binds the JWT session from the pinned
    // provider response to the separately returned user ID.
    let header = URL_SAFE_NO_PAD.decode(header).map_err(|_| UNAVAILABLE)?;
    let header: Header = serde_json::from_slice(&header).map_err(|_| UNAVAILABLE)?;
    if !nonempty(&header.alg) || header.alg == "none" || URL_SAFE_NO_PAD.decode(signature).is_err()
    {
        return Err(UNAVAILABLE);
    }
    let payload = URL_SAFE_NO_PAD.decode(payload).map_err(|_| UNAVAILABLE)?;
    let claims: Claims = serde_json::from_slice(&payload).map_err(|_| UNAVAILABLE)?;
    if !nonempty(&claims.sub)
        || claims.aud != "convex-auth"
        || !matches_issuer(&claims.iss)
        || claims.iat == 0
        || claims.exp <= claims.iat
    {
        return Err(UNAVAILABLE);
    }
    Ok(claims)
}

fn nonempty(field: &str) -> bool {
    !field.trim().is_empty()
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct StoredGrant {
    owner: String,
    subject: String,
    refresh: String,
}

impl StoredGrant {
    fn from_grant(
        grant: Grant,
        expected_owner: Option<&str>,
        now: u64,
    ) -> Result<(Self, Access), &'static str> {
        if expected_owner.is_some_and(|owner| grant.user_id != owner) {
            return Err(UNAVAILABLE);
        }
        let claims = claims(&grant.access_token)?;
        if claims.iat > now.saturating_add(MAX_ISSUER_CLOCK_LEAD_SECONDS) {
            return Err("clock-behind");
        }
        if claims.exp <= now {
            return Err(UNAVAILABLE);
        }
        let stored = Self {
            owner: grant.user_id,
            subject: claims.sub,
            refresh: grant.refresh_token,
        };
        Ok((
            stored,
            Access {
                token: grant.access_token,
                expires_at: claims.exp,
            },
        ))
    }

    fn read(slot: &Slot<'_>, owner: Option<&str>) -> Result<(Record, Self), &'static str> {
        let record = slot.read().map_err(|error| match error.kind() {
            io::ErrorKind::NotFound => SIGNED_OUT,
            _ => UNAVAILABLE,
        })?;
        let stored: Self = serde_json::from_slice(&record.marker).map_err(|_| UNAVAILABLE)?;
        if record.id.is_none()
            || !nonempty(&stored.owner)
            || owner.is_some_and(|owner| stored.owner != owner)
            || !nonempty(&stored.subject)
            || !nonempty(&stored.refresh)
        {
            return Err(UNAVAILABLE);
        }
        Ok((record, stored))
    }

    fn encode(&self) -> Result<Vec<u8>, &'static str> {
        serde_json::to_vec(self).map_err(|_| UNAVAILABLE)
    }
}

struct Active {
    id: SessionId,
    owner: String,
    subject: String,
    access: Access,
}

impl Active {
    fn check_binding(&self, record: &Record, stored: &StoredGrant) -> Result<(), &'static str> {
        if record.id != Some(self.id)
            || stored.owner != self.owner
            || stored.subject != self.subject
        {
            return Err(UNAVAILABLE);
        }
        Ok(())
    }
}

struct Access {
    token: String,
    expires_at: u64,
}

type Clock = fn() -> Result<u64, &'static str>;

struct Provider {
    active: Option<Active>,
    now: Clock,
}

impl Default for Provider {
    fn default() -> Self {
        Self {
            active: None,
            now: || {
                SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|elapsed| elapsed.as_secs())
                    .map_err(|_| UNAVAILABLE)
            },
        }
    }
}

impl Provider {
    fn sign_in(
        &mut self,
        path: &Path,
        owner: Option<&str>,
        credentials: Value,
        send: impl FnOnce(&Value) -> Reply,
    ) -> Result<&'static str, &'static str> {
        let slot = lock_slot(path, owner)?;
        require_no_pending(&slot)?;
        if path.try_exists().map_err(|_| UNAVAILABLE)? {
            return Err(UNAVAILABLE);
        }
        self.active = None;
        let request = mutation("auth:signInWithUsernamePassword", credentials);
        let body = successful_body(send(&request)?)?;
        let grant = refresh_response::decode_complete_sign_in(&body).map_err(|_| UNAVAILABLE)?;
        let (stored, access) = StoredGrant::from_grant(grant, owner, (self.now)()?)?;
        let id = slot.seed(&stored.encode()?).map_err(|_| UNAVAILABLE)?;
        self.active = Some(Active {
            id,
            owner: stored.owner,
            subject: stored.subject,
            access,
        });
        Ok(SIGN_IN_SUCCESS)
    }

    fn resume(
        &mut self,
        path: &Path,
        owner: Option<&str>,
        send: impl FnMut(&Value) -> Reply,
    ) -> Result<&'static str, &'static str> {
        self.active = None;
        let slot = lock_slot(path, owner)?;
        if let Some(state) = slot.sign_out_state().map_err(|_| RETRY)? {
            if owner.is_some() {
                return Err(RETRY);
            }
            // Keep the lock from observing the saved intent through proof and removal.
            // A competing sign-in cannot seed a replacement account in between.
            self.revoke_locked(&slot, owner, Some(state), send)?;
            return Err(SIGNED_OUT);
        }
        let (record, stored) = StoredGrant::read(&slot, owner)?;
        self.active = Some(rotate(&slot, &record, stored, send, self.now)?);
        Ok("authenticated")
    }

    fn access(
        &mut self,
        path: &Path,
        owner: Option<&str>,
        force_refresh: bool,
        send: impl FnOnce(&Value) -> Reply,
    ) -> Result<String, &'static str> {
        // Authenticate all accesses against the current protected slot. Drop a
        // cached bearer if another process replaced or revoked the slot.
        let mut active = self.active.take().ok_or(SIGNED_OUT)?;
        let slot = lock_slot(path, owner)?;
        require_no_pending(&slot)?;
        let (record, stored) = StoredGrant::read(&slot, owner)?;
        active.check_binding(&record, &stored)?;
        if force_refresh || active.access.expires_at <= (self.now)()? {
            active = rotate(&slot, &record, stored, send, self.now)?;
        }
        let access = active.access.token.clone();
        self.active = Some(active);
        Ok(access)
    }

    fn with_confirmed_grant<T>(
        &self,
        path: &Path,
        owner: Option<&str>,
        operation: impl FnOnce(&str) -> Result<T, &'static str>,
    ) -> Result<T, &'static str> {
        let active = self.active.as_ref().ok_or(SIGNED_OUT)?;
        let slot = lock_slot(path, owner)?;
        require_no_pending(&slot)?;
        let (record, stored) = StoredGrant::read(&slot, owner)?;
        active.check_binding(&record, &stored)?;
        // Local protected data needs a confirmed grant, including between access-token rotations.
        // Keep the session slot locked until the operation completes, serializing sign-out.
        operation(&stored.owner)
    }

    fn revoke(
        &mut self,
        path: &Path,
        owner: Option<&str>,
        send: impl FnMut(&Value) -> Reply,
    ) -> Result<&'static str, &'static str> {
        let slot = lock_slot(path, owner)?;
        let state = slot.sign_out_state().map_err(|_| RETRY)?;
        self.revoke_locked(&slot, owner, state, send)
    }

    fn revoke_locked(
        &mut self,
        slot: &Slot<'_>,
        owner: Option<&str>,
        state: Option<SignOutState>,
        mut send: impl FnMut(&Value) -> Reply,
    ) -> Result<&'static str, &'static str> {
        if state != Some(SignOutState::Acknowledged) {
            let (record, stored) = StoredGrant::read(slot, owner).map_err(|err| {
                if owner.is_none() && state.is_some() && err == SIGNED_OUT {
                    RETRY
                } else {
                    err
                }
            })?;
            if owner.is_none() && state.is_none() {
                // A new sign-out must target the account authenticated in this process.
                // An interrupted sign-out can still retry its persisted pending grant.
                self.active
                    .as_ref()
                    .ok_or(SIGNED_OUT)?
                    .check_binding(&record, &stored)?;
            }
            slot.set_sign_out_state(SignOutState::Pending)
                .map_err(|_| RETRY)?;
            self.active = None;
            let (status, body) = send(&refresh_request("auth:signOut", &stored.refresh))?;
            if !refresh_response::acknowledged_sign_out(status.into(), &body) {
                return Err(RETRY);
            }
            // Reuse the exact revoked grant only for this negative provider check.
            let body = successful_body(send(&refresh_request(
                "auth:refreshSession",
                &stored.refresh,
            ))?)?;
            if !matches!(refresh_response::decode(&body), Ok(None)) {
                return Err(RETRY);
            }
            slot.set_sign_out_state(SignOutState::Acknowledged)
                .map_err(|_| RETRY)?;
        }
        self.active = None;
        slot.finish_sign_out().map_err(|_| RETRY)?;
        Ok("revoked")
    }
}

fn rotate(
    slot: &Slot<'_>,
    record: &Record,
    stored: StoredGrant,
    send: impl FnOnce(&Value) -> Reply,
    now: Clock,
) -> Result<Active, &'static str> {
    let body = successful_body(send(&refresh_request(
        "auth:refreshSession",
        &stored.refresh,
    ))?)?;
    let Some(grant) = refresh_response::decode(&body).map_err(|_| UNAVAILABLE)? else {
        slot.remove().map_err(|_| UNAVAILABLE)?;
        return Err(SIGNED_OUT);
    };
    let (successor, access) = StoredGrant::from_grant(grant, Some(&stored.owner), now()?)?;
    if successor.subject != stored.subject || successor.refresh == stored.refresh {
        return Err(UNAVAILABLE);
    }
    let id = slot
        .commit(record, &successor.encode()?)
        .map_err(|_| UNAVAILABLE)?;
    Ok(Active {
        id,
        owner: successor.owner,
        subject: successor.subject,
        access,
    })
}

fn mutation(path: &str, args: Value) -> Value {
    json!({"path": path, "format": "convex_encoded_json", "args": [args]})
}

fn refresh_request(path: &str, token: &str) -> Value {
    mutation(path, json!({"refreshToken": token}))
}

fn successful_body((status, body): (u16, Vec<u8>)) -> Result<Vec<u8>, &'static str> {
    if !(200..300).contains(&status) {
        return Err(RETRY);
    }
    Ok(body)
}

fn require_no_pending(slot: &Slot<'_>) -> Result<(), &'static str> {
    match slot.sign_out_state() {
        Ok(None) => Ok(()),
        _ => Err(RETRY),
    }
}

#[cfg(windows)]
fn is_reparse_point(metadata: &std::fs::Metadata) -> bool {
    metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

#[cfg(windows)]
fn checked_slot<'a>(path: &'a Path, entropy: &'a [u8]) -> Result<Slot<'a>, &'static str> {
    let slot = Slot::lock_with_context(path, entropy).map_err(|_| UNAVAILABLE)?;
    for file in [path.to_owned(), path.with_extension("signout-pending")] {
        match file.symlink_metadata() {
            Ok(metadata) if metadata.is_file() && !is_reparse_point(&metadata) => (),
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            _ => return Err(UNAVAILABLE),
        }
    }
    Ok(slot)
}
