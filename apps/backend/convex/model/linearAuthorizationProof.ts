import { authorizationChallenge, authorizationState, authorizationVerifier } from "./providerAuthorizationProof";

export const linearState = (nonce: string) => authorizationState("linear", nonce);
export const linearVerifier = (nonce: string) => authorizationVerifier("linear", nonce);
export const linearChallenge = (nonce: string) => authorizationChallenge("linear", nonce);
