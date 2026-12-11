# 13 Catalogue and orders

**Goal:** send products in chat, take an order, follow it to done. No payments (task 19).

## Build

1. `products(id, sku UNIQUE, name, description, price_minor INTEGER, currency, image, url, stock INTEGER NULL, active, created_at)`, `orders(id, contact_id, conversation_id, status, total_minor, currency, source, external_id, note, created_at, updated_at)` and `order_items(order_id, product_id NULL, sku, name, price_minor, quantity)`. Money is always whole minor units. Item name and price are copied, so later price edits don't change past orders. `contact_id` and `conversation_id` are `ON DELETE SET NULL`; add orders to task 02's contact merge.
2. Catalogue page: CSV import and export with preview, photos, stock.
3. Sending: a **Products** button in the composer. With a Meta catalogue linked (`catalogId` in the channel config), send WhatsApp single- and multi-product messages. Without one, send photo + name + price + an Order button. Same in the Simulator.
4. Receiving: WhatsApp `order` messages become an order. **Prices come from our catalogue, never from the message**; unknown SKUs keep the message's price and are flagged for review.
5. Statuses: `new → confirmed → packed → shipped → delivered`, or `cancelled`. Only forward, except cancel. Each change can send a message: free text inside the window, otherwise a chosen utility template.
6. Stock drops when confirmed, in one `tx`, never below zero; it returns on cancel.
7. Orders page (list, filter, export), an orders panel in the chat, and bot steps "Show products" and "Take order" with an `order placed` trigger.
8. Shopify orders also appear here, matched by `external_id` so nothing is counted twice.

## Tests
Tampered price ignored; two people confirming the last item, one fails clearly; a duplicate order webhook makes one order; status can't go backwards; an agent sees only orders of contacts they can see; deleting a contact keeps the order without the name.
