# @zeddrix/chat-bot

AI-powered support chatbot for SvelteKit projects using Groq API.

## Features

- **Headless UI** - Fully customizable components with no default styles
- **Groq Integration** - Uses Groq's fast LLaMA models
- **Structured Knowledge Base** - Define your bot's knowledge via configuration
- **Supabase Rate Limiting** - Built-in rate limiting with Supabase
- **Security** - Prompt injection detection and message sanitization
- **TypeScript** - Full type safety

## Installation

```bash
pnpm add @zeddrix/chat-bot
```

## Quick Start

### 1. Run Database Migration (if using rate limiting)

```bash
psql "$DATABASE_URL" -f node_modules/@zeddrix/chat-bot/migrations/rate_limits.sql
```

### 2. Create API Route

```typescript
// src/routes/api/chat/+server.ts
import { createChatHandler } from '@zeddrix/chat-bot/server';
import { GROQ_API_KEY } from '$env/static/private';

export const POST = createChatHandler({
  apiKey: GROQ_API_KEY,
  knowledgeBase: {
    name: 'My App Support',
    description: 'AI assistant for My App',
    aboutSection: 'My App helps users do X, Y, Z.',
    importantLinks: [
      { label: 'Settings', url: '/settings' },
      { label: 'Help', url: '/help' }
    ],
    responseRules: [
      'Keep responses concise',
      'Always provide links'
    ]
  }
});
```

### 3. Add Chat Widget

```svelte
<!-- src/routes/+layout.svelte -->
<script>
  import { ChatWidget } from '@zeddrix/chat-bot';
</script>

<ChatWidget apiEndpoint="/api/chat" class="my-chat" />

<style>
  :global(.my-chat .chat-widget-toggle) {
    position: fixed;
    bottom: 1.5rem;
    right: 1.5rem;
    /* Add your styles */
  }
  /* Style other elements... */
</style>
```

## Configuration

### ChatHandlerConfig

```typescript
interface ChatHandlerConfig {
  // Required
  apiKey: string;
  knowledgeBase: KnowledgeBase;

  // Optional - Rate Limiting
  getSupabase?: (locals) => SupabaseClient;
  rateLimitConfig?: {
    maxPerHour?: number;  // default: 20
    maxPerDay?: number;   // default: 50
    keyPrefix?: string;   // default: 'chat'
  };

  // Optional - Access Control
  checkAccess?: (userId, locals) => Promise<boolean>;
  onMessageSent?: (message, userId) => void;

  // Optional - AI Settings
  model?: string;         // default: 'llama-3.3-70b-versatile'
  temperature?: number;   // default: 0.7
  maxTokens?: number;     // default: 500
  maxHistoryMessages?: number; // default: 10
}
```

### KnowledgeBase

```typescript
interface KnowledgeBase {
  name: string;
  description: string;
  aboutSection: string;
  importantLinks?: Array<{
    label: string;
    url: string;
    description?: string;
  }>;
  faqItems?: Array<{
    question: string;
    answer: string;
  }>;
  responseRules?: string[];
  customSections?: Record<string, string>;
}
```

## Components

All components are headless - they provide structure and functionality but no default styles.

### ChatWidget

Main chat widget with toggle button and chat panel.

```svelte
<ChatWidget
  apiEndpoint="/api/chat"
  class="my-chat"
  let:isOpen
  let:messages
  let:isLoading
>
  <!-- Custom toggle button -->
  <button slot="toggle">Open Chat</button>

  <!-- Custom header -->
  <div slot="header">Support</div>

  <!-- Custom messages -->
  <slot name="messages" />

  <!-- Custom input -->
  <slot name="input" />
</ChatWidget>
```

### ChatMessage

Individual message bubble with markdown support.

```svelte
<ChatMessage {message} class="my-message" />
```

### ChatInput

Message input with send button.

```svelte
<ChatInput
  disabled={isLoading}
  placeholder="Type a message..."
  on:send={handleSend}
/>
```

## CSS Classes

Style these classes to customize appearance:

```css
/* Widget */
.chat-widget { }
.chat-widget-toggle { }
.chat-widget-panel { }
.chat-widget-header { }
.chat-widget-messages { }
.chat-widget-welcome { }
.chat-widget-loading { }
.chat-widget-error { }
.chat-widget-footer { }

/* Message */
.chat-message { }
.chat-message-bubble { }
.chat-message-content { }
.chat-message-link { }
.chat-message-bold { }

/* Input */
.chat-input { }
.chat-input-textarea { }
.chat-input-button { }
.chat-input-icon { }
```

## Server Utilities

```typescript
import {
  createChatHandler,
  createSupabaseRateLimiter,
  detectPromptInjection,
  sanitizeMessage,
  buildSystemPrompt
} from '@zeddrix/chat-bot/server';
```

## License

MIT
