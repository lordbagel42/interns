<script lang="ts">
interface Props {
	status: string;
}

let { status }: Props = $props();
const tone: Record<string, string> = {
	error: "bg-bad/15 text-bad",
	fatal: "bg-bad/25 text-bad",
	warn: "bg-warn/15 text-warn",
	ok: "bg-ok/15 text-ok",
	info: "bg-brand/15 text-brand",
	open: "bg-bad/15 text-bad",
	fixed: "bg-ok/15 text-ok",
	ignored: "bg-muted text-muted-foreground",
};
</script>

<span class="num inline-block rounded px-1.5 py-px text-[11px] uppercase {tone[status] ?? 'bg-muted text-muted-foreground'}"
	>{status}</span
>
