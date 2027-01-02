import type { ConvexClient } from 'convex/browser';
import { makeFunctionReference } from 'convex/server';
import type { Route } from './automatic-assignment';
import { nativeInvoke } from './native-development';
import type { CaptainQuestion, Thread } from './work-tracking';

type Receipt = { workspaceId: string; publicId: string; revision: number; runKey: string; questionId: string };
const claim = makeFunctionReference<'mutation', Receipt & { projectId: string }, { choice: string } | null>('captainReplies:claim');
const finish = makeFunctionReference<'mutation', Receipt & { sent: boolean }, null>('captainReplies:finish');

export function captainDelivery(client: ConvexClient, workspaceId: string, route: Route) {
  return async (link: Thread, question: CaptainQuestion, current: () => boolean) => {
    if (!route.target.captain || !route.captainQuestions || route.url !== link.canonicalUrl ||
        !link.runKey || !link.captainQuestions || !current()) return;
    const { publicId, revision, runKey } = link;
    const receipt = { workspaceId, publicId, revision, runKey, questionId: question.id };
    const permit = await client.mutation(claim, { ...receipt, projectId: route.projectId });
    if (!permit) return;
    let sent = false;
    try {
      if (current() && question.choices.includes(permit.choice)) {
        await nativeInvoke('t3_answer_captain', {
          url: route.url, runKey, questionId: question.id, choice: permit.choice,
        });
        sent = true;
      }
    } finally {
      // Never resend on uncertainty. A new question or a handback makes this receipt obsolete.
      await client.mutation(finish, { ...receipt, sent });
    }
  };
}
