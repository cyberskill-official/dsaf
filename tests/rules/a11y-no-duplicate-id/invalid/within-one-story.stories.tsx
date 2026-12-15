// expect: 1 (stories are scoped one by one; the duplicate inside one story co-renders)
export default {title: 'Caption'}

export const Other = () => <span id="caption">Elsewhere</span>

export const Both = () => (
  <div>
    <span id="caption">One</span>
    <span id="caption">Two</span>
  </div>
)
