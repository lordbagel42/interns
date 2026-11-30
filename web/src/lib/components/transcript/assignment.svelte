<script lang="ts">
import MessagesSquareIcon from "@lucide/svelte/icons/messages-square";
import * as Trace from "$lib/components/ui/trace/index.js";
import { mrkdwn } from "$lib/mrkdwn.js";
import type { Assignment, TextStep } from "$lib/transcript.js";
import { view } from "$lib/view.svelte.js";
import ChatMessage from "./chat-message.svelte";

let {
	step,
	assignment,
	start,
	debug = false,
}: { step: TextStep; assignment: Assignment | null; start: number; debug?: boolean } = $props();
</script>

{#if assignment}
	<ChatMessage id={step.id} who={assignment.requester} text={assignment.request} at={step.at} {start} person tag="hired an intern">
		{#if debug && assignment.context.length}
			<Trace.Root class="items-end">
				<Trace.Collapsible open={view.open.context ?? false} onOpenChange={(o) => (view.open.context = o)} class="items-end">
					<Trace.CollapsibleTrigger>
						<Trace.Line>
							<Trace.Icon><MessagesSquareIcon /></Trace.Icon>
							<Trace.Title>Slack thread HR handed over</Trace.Title>
							<Trace.Description class="text-xs">{assignment.context.length} messages</Trace.Description>
						</Trace.Line>
					</Trace.CollapsibleTrigger>
					<Trace.CollapsibleContent class="w-full max-w-xl self-end">
						<ol class="flex max-h-96 flex-col gap-2 overflow-y-auto py-1 pr-2 text-[13px]">
							{#each assignment.context as line, i (i)}
								<li class="grid grid-cols-[6.5rem_1fr] gap-3">
									<span class="truncate text-right text-muted-foreground/70" title={line.who}>{line.who}</span>
									<span class="min-w-0 whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">
										{@html mrkdwn(line.text)}
									</span>
								</li>
							{/each}
						</ol>
					</Trace.CollapsibleContent>
				</Trace.Collapsible>
			</Trace.Root>
		{/if}
	</ChatMessage>
{:else if debug}
	<ChatMessage id={step.id} who="Intern HR" text={step.text} at={step.at} {start} person tag="assignment" />
{:else}
	<ChatMessage
		id={step.id}
		who="Intern HR"
		text="Assignment hidden. Add ?debug to the end of the URL to show it."
		at={step.at}
		{start}
		person
		tag="assignment"
	/>
{/if}
