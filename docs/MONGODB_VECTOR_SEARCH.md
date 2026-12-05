# MongoDB Atlas Vector Search

The product catalogue stores a 1024-dimensional `embedding` on each product.
Product documents also store `searchableText` and `embeddingUpdatedAt`.

Atlas Vector Search is an optional optimization. The application will first use
exact names and aliases, then stored embeddings when available. It can operate
without a vector index and does not claim vector search works until the index
is configured and verified.

Create an Atlas Search index named `product_embeddings` on the `products`
collection using this definition:

```json
{
  "fields": [
    {
      "type": "vector",
      "path": "embedding",
      "numDimensions": 1024,
      "similarity": "cosine"
    },
    {
      "type": "filter",
      "path": "isActive"
    }
  ]
}
```

Wait until Atlas reports the index status as `READY`, then run
`POST /api/admin/products/reindex` with an authorized admin bearer token.
The current fallback still ranks exact matches and aliases in Node.js while
the index is unavailable or before all embeddings are generated.

## Approval safety

Approval claims an order with a `PROCESSING` status before stock and credit are
updated. Stock decrements are atomic per product and the implementation
compensates decrements and outstanding-credit increments if a later step fails.
MongoDB Atlas replica-set/Atlas transactions can provide stronger all-or-nothing
behavior, but the current workflow does not claim a transaction was used unless
the cluster topology supports and executes one. A duplicate approval cannot
deduct stock twice because only approved orders transition to `APPROVED` after
the stock and credit updates.
