/* Situations to click through. Every step does what a real person or WhatsApp would do; nothing is faked in the order desk itself. */
const ref = () => '4' + String(Math.floor(Math.random() * 1e11)).padStart(11, '0');
const HOUR = 3600e3;
const say = (chat, text) => h => h.receive(chat, typeof text === 'function' ? text(h) : text);
const act = (name, args) => h => h.act(name, h.last().id, args);
const cmd = (chat, word) => h => h.receive(chat, `${word} ${h.last().piNo}`);

export const SCENARIOS = [
  { id: 'full', title: 'Full order, start to finish', steps: [
    { t: 'The customer orders in their WhatsApp group. The codes and metres are read, stock is checked in the Google Sheet and reserved, and a draft PI is ready.', chat: 'c1', do: say('c1', 'Namaste ji, WLS-12 5 mtr, WLS-03 3.5m bhej do') },
    { t: 'Staff approve the draft. The PI gets its number and goes to the customer as a PDF.', chat: 'c1', do: act('approvePI') },
    { t: 'The customer pays and sends the reference number.', chat: 'c1', do: say('c1', () => `Payment done. UTR ${ref()}`) },
    { t: 'Accounts got the reference, customer and PI at the same moment, without anyone forwarding it.', chat: 'accounts' },
    { t: 'The Cutting group got the PI too. The message says that Accounts are still checking the money.', chat: 'cutting' },
    { t: 'Accounts find the money and reply OK with the PI number.', chat: 'accounts', do: cmd('accounts', 'OK') },
    { t: 'Cutting finish and reply CUT. The metres leave the stock in the Google Sheet.', chat: 'cutting', do: cmd('cutting', 'CUT') },
    { t: 'Every check is green, so staff make the final invoice. It goes to the customer.', chat: 'c1', do: act('invoice') }
  ] },
  { id: 'short', title: 'Not enough stock', steps: [
    { t: 'The customer asks for 8 m of WLS-15, but only 3 m are free. No PI is made; the customer is asked what to do.', chat: 'c2', do: say('c2', 'WLS-15 8 mtr\nWLS-07 4 mtr') },
    { t: 'The customer replies 1: send what is available. Stock is checked again, then reserved, and the draft PI is ready.', chat: 'c2', do: say('c2', '1') },
    { t: 'Another customer now asks for the same fabric. The 3 m are reserved, so it shows as out of stock and cannot be sold twice.', chat: 'c3', do: say('c3', 'WLS-15 2 mtr chahiye') }
  ] },
  { id: 'duplicate', title: 'Same order sent twice', steps: [
    { t: 'A normal order comes in.', chat: 'c3', do: say('c3', 'WLS-18 6 mtr, WLS-22 6 mtr') },
    { t: 'The same fabrics and metres come again. The order desk asks before doing anything, and reserves nothing.', chat: 'c3', do: say('c3', 'wls 18 - 6m\nwls 22 - 6m') },
    { t: 'The customer says it was sent twice. The copy is closed and the first order stands.', chat: 'c3', do: say('c3', 'no') }
  ] },
  { id: 'unclear', title: 'Unclear message', steps: [
    { t: 'One code does not exist and one line has no metres. The clear line is kept, and one question goes back.', chat: 'c1', do: say('c1', 'WLS-08 4 mtr, WLS-99 3 mtr aur WLS-05') },
    { t: 'The customer answers in their own words. The answer completes the same order, and the draft PI is ready.', chat: 'c1', do: say('c1', 'sorry WLS-10 3 mtr, aur WLS-05 dhai meter') }
  ] },
  { id: 'wrongref', title: 'Payment not found', steps: [
    { t: 'An order is approved and the PI is with the customer.', chat: 'c2', do: async h => { await h.receive('c2', 'WLS-17 7 mtr'); await h.act('approvePI', h.last().id); } },
    { t: 'A reference arrives. Accounts and Cutting are told.', chat: 'cutting', do: say('c2', () => `paid, ref no ${ref()}`) },
    { t: 'Accounts cannot find the money and reply NO.', chat: 'accounts', do: cmd('accounts', 'NO') },
    { t: 'The Cutting group is told to stop at once.', chat: 'cutting' },
    { t: 'The customer was asked to check the number, and sends the right one.', chat: 'c2', do: say('c2', () => `Sorry, UTR ${ref()}`) },
    { t: 'Accounts confirm. Cutting get the message that lifts the hold.', chat: 'cutting', do: cmd('accounts', 'OK') }
  ] },
  { id: 'usedref', title: 'Same payment reference used twice', steps: [
    { t: 'The first order is paid with a reference.', chat: 'c3', do: async h => { h.memo = ref(); await h.receive('c3', 'WLS-04 5 mtr'); await h.act('approvePI', h.last().id); await h.receive('c3', `UTR ${h.memo}`); } },
    { t: 'A second order is approved.', chat: 'c3', do: async h => { await h.receive('c3', 'WLS-19 5 mtr'); await h.act('approvePI', h.last().id); } },
    { t: 'The customer sends the same reference for it. Accounts get a warning, and Cutting is not told until Accounts say OK.', chat: 'accounts', do: h => h.receive('c3', `UTR ${h.memo} for ${h.last().piNo}`) }
  ] },
  { id: 'fail', title: 'Message to Accounts fails', steps: [
    { t: 'WhatsApp stops accepting messages for the Accounts group. The payment reference is saved, and the message will be tried again.', chat: 'accounts', do: async h => { await h.demo({ fail: 'accounts' }); await h.receive('c1', 'WLS-13 6 mtr'); await h.act('approvePI', h.last().id); await h.receive('c1', `UTR ${ref()}`); } },
    { t: 'It is tried again after 30 seconds, 2 minutes and 10 minutes. After that, staff see a red notice on the order desk.', chat: 'accounts', do: async h => { for (const min of [1, 3, 11]) await h.skip(min * 60e3); } },
    { t: 'WhatsApp works again. Staff press “Send again” and Accounts get the message once.', chat: 'accounts', do: async h => { await h.demo({ fail: '' }); await h.resend(h.failed().id); } }
  ] },
  { id: 'offline', title: 'Google Sheet does not answer', steps: [
    { t: 'The Google Sheet is offline when an order arrives. Nothing is promised; the customer hears that stock is being checked.', chat: 'c2', do: async h => { await h.demo({ offline: true }); await h.receive('c2', 'WLS-21 4 mtr, WLS-06 3 mtr'); } },
    { t: 'The sheet is back. The desk checks again by itself and the draft PI is ready.', chat: 'c2', do: async h => { await h.demo({ offline: false }); await h.skip(60e3); } }
  ] },
  { id: 'unpaid', title: 'PI not paid in time', steps: [
    { t: 'A PI goes out and 9 m of WLS-10 are reserved.', chat: 'c1', do: async h => { await h.receive('c1', 'WLS-10 9 mtr'); await h.act('approvePI', h.last().id); } },
    { t: '25 hours pass without payment. The PI expires, the customer is told, and the fabric can be sold again.', chat: 'c1', do: h => h.skip(25 * HOUR) }
  ] }
];

/* message ideas for the box under the chat */
export const IDEAS = {
  customer: ['WLS-12 5 mtr, WLS-03 3.5m bhej do', 'WLS-17 aur WLS-18 dono 4-4 meter', 'WLS-15 available hai?', '5 mtr sand dune chahiye', 'WLS-07 dhai mtr\nWLS-08 saadhe teen meter', 'Good morning ji'],
  payment: h => [`UTR ${ref()}`, 'payment done', `paid Rs 5,000 ref ${ref()}`]
};
