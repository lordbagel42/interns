<script lang="ts">
import type { FormerIntern } from "$lib/wall.js";

/**
 * An intern's badge on its lanyard, the way HR prints it in Slack. Given a former intern it is theirs, stamped; given
 * nobody it is the next intern's, not printed yet. Its size follows its font size.
 */
let { intern }: { intern: FormerIntern | null } = $props();

const code = $derived(`INT-${String(intern ? intern.number : 0).padStart(4, "0")}`);
/** A made-up barcode, the same for the same intern. */
const bars = $derived(
	[...(intern ? `${intern.name}${intern.number}${intern.name}` : "the-next-intern")].map(
		(c) => [7, 2, 4, 5, 9][c.charCodeAt(0) % 5] as number,
	),
);
</script>

<div class="badge" class:stamped={intern !== null}>
	<div class="strap left"></div>
	<div class="strap right"></div>
	<div class="clip"></div>
	<div class="card">
		<div class="band"><span class="slot"></span>INTERN · TEMPORARY BADGE</div>
		<div class="who">
			{#if intern}
				<img src={intern.portrait} alt={`ID photo of ${intern.name}`} />
			{:else}
				<div class="nobody" aria-hidden="true"><span>?</span></div>
			{/if}
			<div class="min-w-0">
				<div class="name">{intern?.name ?? "Next"}</div>
				<div class="number">Intern {intern ? intern.number.toLocaleString("en-US") : "—"}</div>
			</div>
		</div>
		<p class="school">{intern?.school ?? "starts when someone says “hey intern”"}</p>
		<!-- A former intern's badge keeps this space clear: the stamp lands on it. -->
		{#if !intern}
			<dl>
				<div><dt>Supervisor</dt><dd>you</dd></div>
				<div><dt>Desk</dt><dd>a fresh one</dd></div>
			</dl>
		{/if}
		<div class="barcode" aria-hidden="true">
			{#each bars as width, i (i)}<span style={`width:${width / 16}em`}></span>{/each}
		</div>
		<div class="code">{code} · {intern ? "expired when the task was done" : "expires when the task is done"}</div>
		{#if intern}<div class="stamp"><span>FIRED</span></div>{/if}
	</div>
</div>

<style>
	.badge {
		position: relative;
		width: 19em;
		height: 26.5em;
		transform-origin: 50% -38em;
		transform: rotate(2.5deg);
		animation: settle 2.4s cubic-bezier(0.16, 1, 0.3, 1) both;
	}
	.strap {
		position: absolute;
		left: calc(50% - 0.55em);
		bottom: calc(100% - 0.3em);
		width: 1.1em;
		/* --strap: how much lanyard shows above the badge. The page sets it; a short one fades out at its top. */
		height: var(--strap, 120vh);
		background: linear-gradient(90deg, var(--brand), oklch(0.6 0.16 250));
		mask-image: linear-gradient(to top, #000 calc(100% - var(--strap-fade, 0em)), transparent);
		transform-origin: 50% 100%;
	}
	.strap.left {
		transform: rotate(-8deg);
	}
	.strap.right {
		transform: rotate(8deg);
	}
	.clip {
		position: absolute;
		left: calc(50% - 1.1em);
		top: -1.1em;
		width: 2.2em;
		height: 2.4em;
		border-radius: 0.5em;
		background: linear-gradient(180deg, #d4d4d4, #8a8a8a);
	}
	.card {
		position: absolute;
		inset: 0;
		overflow: hidden;
		border-radius: 1.25em;
		background: #fafaf9;
		color: #0a0a0a;
		box-shadow: 0 1.6em 3.6em rgb(0 0 0 / 0.6);
	}
	.band {
		position: relative;
		padding: 1.65em 0 0.7em;
		background: #0a0a0a;
		color: #fafafa;
		text-align: center;
		font-size: 0.78em;
		font-weight: 700;
		letter-spacing: 0.14em;
	}
	.slot {
		position: absolute;
		top: 0.6em;
		left: calc(50% - 1.8em);
		width: 3.6em;
		height: 0.7em;
		border-radius: 1em;
		background: #3a3a3a;
	}
	.who {
		display: flex;
		align-items: center;
		gap: 1em;
		padding: 1.1em 1.4em 0;
	}
	.who img,
	.nobody {
		width: 6.2em;
		height: 6.2em;
		flex-shrink: 0;
		border-radius: 0.85em;
		background: #e7e5e4;
	}
	.nobody {
		display: grid;
		place-items: center;
		box-sizing: border-box;
		border: 0.12em dashed #c4c4c4;
		background: none;
		color: #c4c4c4;
	}
	.nobody span {
		font-size: 3em;
		font-weight: 700;
	}
	.name {
		overflow: hidden;
		text-overflow: ellipsis;
		white-space: nowrap;
		font-size: 2.2em;
		line-height: 1.05;
		font-weight: 800;
		letter-spacing: -0.03em;
	}
	.number {
		margin-top: 0.4em;
		color: #404040;
		font-family: var(--font-mono);
		font-variant-numeric: tabular-nums;
	}
	.school {
		display: -webkit-box;
		height: 3em;
		margin: 0.9em 1.6em 0;
		overflow: hidden;
		-webkit-box-orient: vertical;
		-webkit-line-clamp: 2;
		line-clamp: 2;
		color: #404040;
		font-size: 0.88em;
		font-style: italic;
		line-height: 1.5;
	}
	dl {
		margin: 0.9em 1.4em 0;
		padding-top: 0.8em;
		border-top: 1px solid #d6d3d1;
		font-size: 0.88em;
		line-height: 1.6;
	}
	dl div {
		display: flex;
		justify-content: space-between;
		gap: 1em;
	}
	dt {
		color: #57534e;
	}
	dd {
		font-weight: 600;
	}
	.barcode {
		position: absolute;
		left: 1.4em;
		right: 1.4em;
		bottom: 2.6em;
		display: flex;
		gap: 0.14em;
		height: 2.9em;
		overflow: hidden;
	}
	.barcode span {
		flex-shrink: 0;
		background: #0a0a0a;
	}
	.code {
		position: absolute;
		left: 1.4em;
		right: 1.4em;
		bottom: 1.05em;
		overflow: hidden;
		color: #57534e;
		font-family: var(--font-mono);
		font-size: 0.6em;
		white-space: nowrap;
	}
	.stamp {
		position: absolute;
		/* Below the school line, which takes up to two lines; the stamp may run over the barcode. */
		inset: 15.9em 0 auto;
		display: flex;
		justify-content: center;
		transform: rotate(-13deg);
		mix-blend-mode: multiply;
		animation: stamp 0.28s cubic-bezier(0.5, 0, 0.9, 0.4) 1.1s both;
	}
	.stamp span {
		padding: 0.02em 0.22em 0.06em;
		border: 0.1em solid oklch(0.56 0.22 27);
		border-radius: 0.14em;
		color: oklch(0.56 0.22 27);
		font-size: 4.4em;
		line-height: 1;
		font-weight: 900;
		letter-spacing: 0.03em;
		opacity: 0.86;
	}
	/* The stamp knocks the badge, and it settles again. */
	.stamped {
		animation:
			settle 1.1s cubic-bezier(0.16, 1, 0.3, 1) both,
			knock 1.3s cubic-bezier(0.16, 1, 0.3, 1) 1.36s both;
	}
	@keyframes settle {
		from {
			transform: rotate(-9deg);
		}
		to {
			transform: rotate(2.5deg);
		}
	}
	@keyframes knock {
		0% {
			transform: rotate(2.5deg);
		}
		18% {
			transform: rotate(4.4deg) translateY(0.25em);
		}
		100% {
			transform: rotate(2.5deg);
		}
	}
	@keyframes stamp {
		from {
			opacity: 0;
			transform: rotate(-13deg) scale(2.8);
		}
		to {
			opacity: 1;
			transform: rotate(-13deg) scale(1);
		}
	}
	@media (prefers-reduced-motion: reduce) {
		.badge,
		.stamped,
		.stamp {
			animation: none;
		}
	}
</style>
