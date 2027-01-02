import {
	historyOf,
	type KeptAct,
	type ReceiveAct,
	type SendAct
} from './extension-history';
import { Receives } from './extension-receive';
import { Sends } from './extension-send';
import type { ExtensionHandler, ExtensionPart } from './extension-types';

/** Being paid in units, paying in them, and what became of both. */
export const payments: ExtensionPart = {
	routes: [
		{
			method: 'POST',
			path: '/receive/quote',
			scopes: ['invoice'],
			summary: 'What an invoice for a number of units asks for'
		},
		{
			method: 'POST',
			path: '/receive',
			scopes: ['invoice'],
			idempotent: true,
			summary: 'Makes the invoice of a quote'
		},
		{
			method: 'GET',
			path: '/receive',
			scopes: ['readonly', 'invoice'],
			summary: 'An invoice by its payment hash, and what came of it'
		},
		{
			method: 'POST',
			path: '/send/quote',
			summary: 'What paying a Lightning invoice takes from the wallet'
		},
		{
			method: 'POST',
			path: '/send',
			idempotent: true,
			summary: 'Pays the invoice of a quote'
		},
		{
			method: 'GET',
			path: '/send',
			scopes: ['readonly'],
			summary: 'A payment by its payment hash, and how it stands'
		},
		{
			method: 'GET',
			path: '/history',
			scopes: ['readonly'],
			summary:
				'What the wallet has sent, received and switched, the newest first'
		}
	],
	events: ['receive', 'payment'],
	attach(core) {
		const receives = new Receives(core);
		const sends = new Sends(core);
		/** Takes in what the host knows now, of every act or of some. True while an end may come soon. */
		const look = (
			some: (act: KeptAct<SendAct | ReceiveAct>) => boolean = () => true
		): boolean => {
			const service = core.service();
			if (!service) return false;
			const batch = {};
			const received = receives.acts().filter(some);
			const sent = sends.acts().filter(some);
			const faults: unknown[] = [];
			for (const run of [
				...received.map((act) => () => receives.look(service, act, batch)),
				...sent.map((act) => () => sends.look(service, act))
			])
				try {
					run();
				} catch (error) {
					// The others are looked at all the same.
					faults.push(error);
				}
			if (faults.length) throw faults[0];
			return [...received, ...sent].some(
				({ row: { phase } }) => phase === 'waiting' || phase === 'sending'
			);
		};
		/** What a route answers is as the host has it now. */
		const looked =
			(handler: ExtensionHandler): ExtensionHandler =>
			(request) => {
				const asked = request.query.get('paymentHash')?.toLowerCase();
				try {
					look(({ open, row }) => open || row.paymentHash === asked);
				} catch (error) {
					core.fault(error);
				}
				return handler(request);
			};
		return {
			handlers: {
				'POST /receive/quote': (request) => receives.quote(request),
				'POST /receive': looked((request) => receives.start(request)),
				'GET /receive': looked((request) => receives.find(request)),
				'POST /send/quote': looked((request) => sends.quote(request)),
				'POST /send': looked((request) => sends.start(request)),
				'GET /send': looked((request) => sends.find(request)),
				'GET /history': looked((request) => historyOf(core, request))
			},
			steps: [{ name: 'payments', run: () => look() }],
			// At once: a pass may be waiting for the chain server just then.
			onEvent(event): void {
				if (event.type !== 'invoice' && event.type !== 'payment') return;
				const ended = event.paymentHash.toString('hex');
				look(({ row }) => row.paymentHash === ended);
			}
		};
	}
};
