import { createKnowledgeRetriever, memorySource } from '../retrieval/sources.js';
export const GOLDEN_DOCUMENTS = [
    {
        id: 'account-password',
        title: 'Reset your password',
        content: '# Reset your password\n\nOpen Settings, choose Security and press Forgot password. We email a reset link that expires after one hour.\n\n## Paano mag-reset ng password\n\nPindutin ang Forgot password sa login screen at sundin ang link na ipinadala sa email.'
    },
    {
        id: 'account-email',
        title: 'Change your email address',
        content: '# Change your email address\n\nOpen Settings, Security and press Change email. We send a confirmation link to the new address and the old address stays active until the link is confirmed. The link expires after one day.'
    },
    {
        id: 'account-delete',
        title: 'Delete your account',
        content: '# Delete your account\n\nDeleting an account removes every note permanently after a 14 day grace period. Open Settings, Privacy, then Delete account. Export your notes first because they cannot be restored afterwards.'
    },
    {
        id: 'billing-cancel',
        title: 'Cancel your subscription',
        content: '# Cancel your subscription\n\nOpen Billing and press Cancel plan. Premium features stay active until the end of the paid period and no partial credits are given.\n\n## Paano mag-cancel\n\nPindutin ang Cancel plan sa Billing para itigil ang subscription.'
    },
    {
        id: 'billing-payment',
        title: 'Update your payment method',
        content: '# Update your payment method\n\nOpen Billing and press Payment method to replace the card on file. The new card is charged at the next renewal and the old card is removed.'
    },
    {
        id: 'billing-invoices',
        title: 'Download invoices',
        content: '# Download invoices\n\nInvoices are listed under Billing, History. Each invoice has a PDF download button and shows the tax number of your company.'
    },
    {
        id: 'sync-troubleshoot',
        title: 'Notes are not syncing',
        content: '# Notes are not syncing\n\nCheck that the device is online, then pull down to refresh. A red cloud icon means the last upload failed. Sign out and sign in again to force a full resync.'
    },
    {
        id: 'sync-offline',
        title: 'Working offline',
        content: '# Working offline\n\nLarkspur keeps notes on the device so you can write without a connection. Changes upload automatically when the network returns. When two edits collide both versions are kept.'
    },
    {
        id: 'export-notes',
        title: 'Export your notes',
        content: '# Export your notes\n\nExport to Markdown, PDF or a zip archive from Settings, Data. Large libraries may take several minutes and we email a download link when ready.\n\n## I-export ang mga note\n\nPumunta sa Settings, Data at piliin ang format na gusto mo.'
    },
    {
        id: 'share-notebook',
        title: 'Share a notebook',
        content: '# Share a notebook\n\nInvite teammates by email from the Share menu. Viewers can read and editors can change notes. Remove access at any time from the member list.'
    },
    {
        id: 'keyboard-shortcuts',
        title: 'Keyboard shortcuts',
        content: '# Keyboard shortcuts\n\nPress Ctrl+K to open the command palette, Ctrl+N for a new note and Ctrl+Shift+F to search everything.'
    },
    {
        id: 'tags-search',
        title: 'Tags and search',
        content: '# Tags and search\n\nAdd a tag with the hash symbol. Search accepts quotes for an exact phrase and a minus sign to exclude a word.'
    },
    {
        id: 'security-2fa',
        title: 'Two step verification',
        content: '# Two step verification\n\nTurn on two step verification in Security to require a code from an authenticator app at sign in. Save your recovery codes in a safe place.'
    },
    {
        id: 'trash-recovery',
        title: 'Trash and recovery',
        content: '# Trash and recovery\n\nDeleted notes stay in Trash for 30 days and can be restored. After that they are erased and cannot be recovered.'
    },
    {
        id: 'language-settings',
        title: 'Language settings',
        content: '# Language settings\n\nOpen Settings, then Language to pick the display language.\n\n## Cambiar el idioma\n\nAbre Ajustes, elige Idioma y selecciona el idioma de la aplicación.'
    }
];
export const GOLDEN_SYNONYMS = {
    erase: ['delete'],
    terminate: ['cancel'],
    membership: ['subscription', 'plan'],
    collaborate: ['share'],
    profile: ['account'],
    receipt: ['invoice'],
    backup: ['export']
};
export const GOLDEN_STOPWORDS = [
    'a',
    'an',
    'and',
    'are',
    'be',
    'can',
    'do',
    'for',
    'how',
    'i',
    'in',
    'is',
    'it',
    'my',
    'of',
    'on',
    'or',
    'the',
    'to',
    'we',
    'with',
    'what',
    'when',
    'who',
    'ang',
    'ko',
    'mag',
    'ng',
    'sa',
    'de',
    'el',
    'la',
    'mi'
];
export const GOLDEN_CASES = [
    {
        id: 'direct-password',
        query: 'how do I reset my password',
        expected: ['account-password'],
        category: 'direct'
    },
    {
        id: 'direct-delete',
        query: 'delete my account',
        expected: ['account-delete'],
        category: 'direct'
    },
    {
        id: 'direct-cancel',
        query: 'cancel my subscription',
        expected: ['billing-cancel'],
        category: 'direct'
    },
    {
        id: 'direct-invoice',
        query: 'download an invoice as pdf',
        expected: ['billing-invoices'],
        category: 'direct'
    },
    {
        id: 'direct-export',
        query: 'export my notes to markdown',
        expected: ['export-notes'],
        category: 'direct'
    },
    {
        id: 'direct-share',
        query: 'share a notebook with a teammate',
        expected: ['share-notebook'],
        category: 'direct'
    },
    {
        id: 'direct-shortcut',
        query: 'keyboard shortcut for the command palette',
        expected: ['keyboard-shortcuts'],
        category: 'direct'
    },
    {
        id: 'direct-trash',
        query: 'restore a deleted note from trash',
        expected: ['trash-recovery'],
        category: 'direct'
    },
    {
        id: 'paraphrase-premium',
        query: 'stop paying for the premium plan',
        expected: ['billing-cancel'],
        category: 'paraphrase'
    },
    {
        id: 'paraphrase-cloud',
        query: 'a red cloud icon shows and uploads failed',
        expected: ['sync-troubleshoot'],
        category: 'paraphrase'
    },
    {
        id: 'paraphrase-offline',
        query: 'write without a connection and upload later',
        expected: ['sync-offline'],
        category: 'paraphrase'
    },
    {
        id: 'paraphrase-code',
        query: 'require a code from an authenticator app when I sign in',
        expected: ['security-2fa'],
        category: 'paraphrase'
    },
    {
        id: 'paraphrase-exact',
        query: 'search for an exact phrase in quotes',
        expected: ['tags-search'],
        category: 'paraphrase'
    },
    {
        id: 'synonym-erase',
        query: 'erase my profile',
        expected: ['account-delete'],
        category: 'synonym'
    },
    {
        id: 'synonym-terminate',
        query: 'terminate my membership',
        expected: ['billing-cancel'],
        category: 'synonym'
    },
    {
        id: 'synonym-collaborate',
        query: 'collaborate with others on a notebook',
        expected: ['share-notebook'],
        category: 'synonym'
    },
    {
        id: 'synonym-receipt',
        query: 'where is my receipt',
        expected: ['billing-invoices'],
        category: 'synonym'
    },
    {
        id: 'multilingual-password',
        query: 'paano mag-reset ng password ko',
        expected: ['account-password'],
        category: 'multilingual'
    },
    {
        id: 'multilingual-cancel',
        query: 'paano i-cancel ang subscription',
        expected: ['billing-cancel'],
        category: 'multilingual'
    },
    {
        id: 'multilingual-export',
        query: 'gusto kong i-export ang mga note ko',
        expected: ['export-notes'],
        category: 'multilingual'
    },
    {
        id: 'multilingual-language',
        query: 'cambiar el idioma de la aplicacion',
        expected: ['language-settings'],
        category: 'multilingual'
    },
    {
        id: 'hard-link',
        query: 'the link in the settings security email',
        expected: ['account-password'],
        category: 'hard'
    },
    {
        id: 'hard-card',
        query: 'the card is charged at the next renewal',
        expected: ['billing-payment'],
        category: 'hard'
    },
    {
        id: 'hard-stuff',
        query: 'i want my stuff out of the app',
        expected: ['export-notes'],
        category: 'hard'
    },
    {
        id: 'negative-weather',
        query: 'what is the weather in Cebu tomorrow',
        expected: [],
        category: 'negative'
    },
    { id: 'negative-recipe', query: 'recipe for roast chicken', expected: [], category: 'negative' },
    {
        id: 'negative-sports',
        query: 'who won the basketball final yesterday',
        expected: [],
        category: 'negative'
    },
    { id: 'negative-joke', query: 'tell me a joke about cats', expected: [], category: 'negative' },
    { id: 'negative-taglish', query: 'magkano ang bigas ngayon', expected: [], category: 'negative' }
];
export function createGoldenRetriever() {
    return createKnowledgeRetriever(memorySource(GOLDEN_DOCUMENTS), {
        bm25: { synonyms: GOLDEN_SYNONYMS, stopwords: GOLDEN_STOPWORDS, foldDiacritics: true }
    });
}
