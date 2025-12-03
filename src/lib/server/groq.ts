/**
 * Groq API Client
 * Handles communication with Groq's chat completion API
 */

import type { ChatMessageRole } from '../types/index.js';

/**
 * Message format for Groq API
 */
interface GroqMessage {
	role: ChatMessageRole;
	content: string;
}

/**
 * Configuration for Groq API call
 */
interface GroqConfig {
	apiKey: string;
	model?: string;
	temperature?: number;
	maxTokens?: number;
}

/**
 * Response from Groq API
 */
interface GroqResponse {
	success: boolean;
	message?: string;
	error?: string;
}

/**
 * Send messages to Groq API and get completion
 *
 * @param messages - Array of messages to send
 * @param config - Groq configuration
 * @returns Response with success status and message or error
 */
export async function sendToGroq(
	messages: GroqMessage[],
	config: GroqConfig
): Promise<GroqResponse> {
	const {
		apiKey,
		model = 'llama-3.3-70b-versatile',
		temperature = 0.7,
		maxTokens = 500
	} = config;

	try {
		const response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
			method: 'POST',
			headers: {
				Authorization: `Bearer ${apiKey}`,
				'Content-Type': 'application/json'
			},
			body: JSON.stringify({
				model,
				messages: messages.map((m) => ({
					role: m.role,
					content: m.content
				})),
				temperature,
				max_tokens: maxTokens,
				top_p: 1,
				stream: false
			})
		});

		if (!response.ok) {
			const errorData = await response.text();
			console.error('Groq API error:', response.status, errorData);

			if (response.status === 429) {
				return {
					success: false,
					error: 'Our support chat is very busy right now. Please try again in a moment.'
				};
			}

			return {
				success: false,
				error: 'Something went wrong. Please try again.'
			};
		}

		const data = await response.json();
		const assistantMessage = data.choices?.[0]?.message?.content;

		if (!assistantMessage) {
			console.error('Empty response from Groq:', data);
			return {
				success: false,
				error: 'Something went wrong. Please try again.'
			};
		}

		return {
			success: true,
			message: assistantMessage
		};
	} catch (error) {
		console.error('Groq API error:', error);
		return {
			success: false,
			error: 'Something went wrong. Please try again.'
		};
	}
}
