// Semicolon-free (Prettier semi: false) stories are scoped one export at a time, like stories with semicolons.
export default {title: 'Headings'}

export const A = () => (
  <div>
    <h1>Story A</h1>
  </div>
)

export const B = () => (
  <form>
    <h3>Story B</h3>
  </form>
)
