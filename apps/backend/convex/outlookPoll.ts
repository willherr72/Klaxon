"use node";

import { defineOutlookDeltaPoll } from "./model/outlookDeltaPoll";
import { outlookHttpReader } from "./model/outlookHttp";
import { defineOutlookRecoveryPoll } from "./model/outlookRecoveryPoll";

const read = outlookHttpReader(request => fetch(request));

export const poll = defineOutlookDeltaPoll(read);
export const recover = defineOutlookRecoveryPoll(read);
