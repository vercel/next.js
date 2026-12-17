import { WORKFLOW_DESERIALIZE, WORKFLOW_SERIALIZE } from '@workflow/serde'

export class Order {
  constructor(
    public id: string,
    public amount: number,
    public currency: string = 'USD'
  ) {}

  static [WORKFLOW_SERIALIZE](instance: Order) {
    return {
      id: instance.id,
      amount: instance.amount,
      currency: instance.currency,
    }
  }

  static [WORKFLOW_DESERIALIZE](data: {
    id: string
    amount: number
    currency: string
  }) {
    return new Order(data.id, data.amount, data.currency)
  }

  format(): string {
    return `${this.id}:${this.amount}${this.currency}`
  }
}
